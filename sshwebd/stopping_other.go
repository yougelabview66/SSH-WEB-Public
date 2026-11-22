//go:build !linux

package main

// macOS、Windows：认不出在关机 (Windows 关机时守护进程直接被结束，收不到通知)，照旧
func hostStopping() bool { return false }
