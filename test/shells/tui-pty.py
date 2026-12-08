"""Forward a real terminal's input *and* raw render stream to the shells fixture."""
import fcntl
import os
import pty
import select
import struct
import subprocess
import sys
import termios

master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 45, 112, 0, 0))
with subprocess.Popen(sys.argv[1:], stdin=slave, stdout=slave, stderr=slave) as pi:
    os.close(slave)
    try:
        while pi.poll() is None:
            ready, _, _ = select.select([master, 0], [], [], .2)
            if master in ready:
                try:
                    sys.stdout.buffer.write(os.read(master, 65536))
                    sys.stdout.buffer.flush()
                except OSError:
                    break
            if 0 in ready:
                data = os.read(0, 4096)
                if not data:
                    break
                os.write(master, data)
    finally:
        if pi.poll() is None:
            pi.terminate()
            try:
                pi.wait(timeout=10)
            except subprocess.TimeoutExpired:
                pi.kill()
        pi.wait()
        os.close(master)
sys.exit(pi.returncode)
