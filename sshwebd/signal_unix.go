//go:build !windows

package main

import (
	"os"
	"os/signal"
	"syscall"
)

// 关机 / 注销时系统发 SIGTERM (systemd 等)，SSH 那边的会话组没了可能发 SIGHUP：没写的会话写完再退出，存的不删 (见 persist.go)
func onShutdown(d *daemon) {
	ch := make(chan os.Signal, 1)
	signal.Notify(ch, syscall.SIGTERM, syscall.SIGHUP, os.Interrupt)
	go func() {
		sig := <-ch
		d.shutdown("收到 " + sig.String() + " (关机、注销等)")
		os.Exit(0)
	}()
}
