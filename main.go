package main

import (
	"context"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/bitscr/web-ssh/internal/server"
)

var (
	version   = "0.1.0"
	buildDate = "dev"
)

// 监听地址固定;会话与并发上限可通过 WEBSSH_MAX_* 环境变量调节。
const (
	listenAddr                = "127.0.0.1:23456"
	idleMin                   = 10
	maxMin                    = 180
	maxSessionsDefault        = 64
	maxSFTPSessionsDefault    = 32
	maxHTTPRequestsDefault    = 128
	maxHTTPConnectionsDefault = 256
)

func main() {
	reg := server.NewRegistry(server.Config{
		IdleTimeout: time.Duration(idleMin) * time.Minute,
		MaxLifetime: time.Duration(maxMin) * time.Minute,
		MaxSessions: server.IntEnv("WEBSSH_MAX_SESSIONS", maxSessionsDefault),
	})
	defer reg.Shutdown()
	fileReg := server.NewFileRegistryWithLimit(server.IntEnv("WEBSSH_MAX_SFTP_SESSIONS", maxSFTPSessionsDefault))
	defer fileReg.Shutdown()

	mux := server.LimitRequests(
		server.Handler(reg, fileReg, fmt.Sprintf("%s (%s)", version, buildDate), false),
		server.IntEnv("WEBSSH_MAX_HTTP_REQUESTS", maxHTTPRequestsDefault),
	)
	listener, err := net.Listen("tcp", listenAddr)
	if err != nil {
		log.Fatalf("HTTP listener failed: %v", err)
	}
	listener = server.LimitListener(listener, server.IntEnv("WEBSSH_MAX_HTTP_CONNECTIONS", maxHTTPConnectionsDefault))
	defer listener.Close()
	srv := &http.Server{
		Addr:              listenAddr,
		Handler:           mux,
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       15 * time.Minute,
		WriteTimeout:      15 * time.Minute,
		IdleTimeout:       120 * time.Second,
		MaxHeaderBytes:    1 << 20,
	}

	go func() {
		log.Printf("web-ssh %s listening on http://%s (idle=%dm max=%dm ssh-sessions=%d sftp-sessions=%d http-inflight=%d http-connections=%d)",
			version, listenAddr, idleMin, maxMin,
			server.IntEnv("WEBSSH_MAX_SESSIONS", maxSessionsDefault),
			server.IntEnv("WEBSSH_MAX_SFTP_SESSIONS", maxSFTPSessionsDefault),
			server.IntEnv("WEBSSH_MAX_HTTP_REQUESTS", maxHTTPRequestsDefault),
			server.IntEnv("WEBSSH_MAX_HTTP_CONNECTIONS", maxHTTPConnectionsDefault))
		if err := srv.Serve(listener); err != nil && err != http.ErrServerClosed {
			log.Fatalf("HTTP server failed: %v", err)
		}
	}()

	stop := make(chan os.Signal, 1)
	signal.Notify(stop, os.Interrupt, syscall.SIGTERM)
	<-stop
	log.Println("shutting down...")
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = srv.Shutdown(ctx)
	log.Println("bye")
}
