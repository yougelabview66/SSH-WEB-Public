# 在伪终端里跑一个程序，把它的输入输出接到自己的 stdin / stdout (SSH 的 shell 通道)；fd 3 收「行 列」改大小
import os, pty, sys, select, fcntl, termios, struct, subprocess, signal
rows, cols = int(sys.argv[1]), int(sys.argv[2])
cmd = sys.argv[3:]
m, s = pty.openpty()
def setsize(r, c): fcntl.ioctl(s, termios.TIOCSWINSZ, struct.pack('HHHH', r, c, 0, 0))
setsize(rows, cols)
def pre():
    os.setsid(); fcntl.ioctl(0, termios.TIOCSCTTY, 0)
p = subprocess.Popen(cmd, stdin=s, stdout=s, stderr=s, preexec_fn=pre, close_fds=True)
os.close(s)
ctl = 3
optout = False; seen = b''
try: os.fstat(ctl)
except OSError: ctl = None
fds = [m, 0] + ([ctl] if ctl is not None else [])
while True:
    try: r, _, _ = select.select(fds, [], [], 0.5)
    except InterruptedError: continue
    if p.poll() is not None and m not in r: break
    if m in r:
        try: d = os.read(m, 65536)
        except OSError: break
        if not d: break
        os.write(1, d)
        if not optout:
            seen = (seen + d)[-4000:]
            if b'auto mode your default' in seen:
                optout = True; os.write(m, b'\x1b[B'); import time; time.sleep(0.4); os.write(m, b'\r')
    if 0 in r:
        d = os.read(0, 65536)
        if not d: break
        os.write(m, d)
    if ctl is not None and ctl in r:
        d = os.read(ctl, 1024)
        if not d: fds.remove(ctl); continue
        for line in d.decode().split('\n'):
            parts = line.split()
            if len(parts) == 2:
                rr, cc = int(parts[0]), int(parts[1])
                fcntl.ioctl(m, termios.TIOCSWINSZ, struct.pack('HHHH', rr, cc, 0, 0))
                try: os.killpg(os.getpgid(p.pid), signal.SIGWINCH)
                except Exception: pass
try: p.kill()
except Exception: pass
