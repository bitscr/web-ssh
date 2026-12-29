package server

import (
	"net"
	"sync"
)

const defaultMaxConnections = 256

// LimitListener bounds the number of accepted TCP connections. It deliberately
// stops calling the underlying listener when the limit is full, so additional
// clients remain in the kernel listen backlog instead of consuming a file
// descriptor and a goroutine in the gateway. Closing the listener also wakes
// an Accept blocked on the limit semaphore.
func LimitListener(inner net.Listener, max int) net.Listener {
	if inner == nil {
		return nil
	}
	if max <= 0 {
		max = defaultMaxConnections
	}
	return &limitedListener{
		Listener: inner,
		slots:    make(chan struct{}, max),
		done:     make(chan struct{}),
	}
}

type limitedListener struct {
	net.Listener
	slots chan struct{}
	done  chan struct{}
	once  sync.Once
}

func (l *limitedListener) Accept() (net.Conn, error) {
	select {
	case l.slots <- struct{}{}:
	case <-l.done:
		return nil, net.ErrClosed
	}
	conn, err := l.Listener.Accept()
	if err != nil {
		<-l.slots
		return nil, err
	}
	return &limitedConn{Conn: conn, release: func() { <-l.slots }}, nil
}

func (l *limitedListener) Close() error {
	l.once.Do(func() { close(l.done) })
	return l.Listener.Close()
}

type limitedConn struct {
	net.Conn
	once    sync.Once
	release func()
}

func (c *limitedConn) Close() error {
	err := c.Conn.Close()
	c.once.Do(c.release)
	return err
}
