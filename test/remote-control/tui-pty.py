"""Run the e2e's pi in a real PTY; forward input and optionally capture rendering with --capture."""
import fcntl
import os
import pty
import select
import struct
import subprocess
import sys
import termios

capture = sys.argv[1:2] == ["--capture"]
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 32, 100, 0, 0))


def drain():
    data = os.read(master, 65536)
    if capture:
        sys.stdout.buffer.write(data)
        sys.stdout.buffer.flush()


with subprocess.Popen(sys.argv[2 if capture else 1:], stdin=slave, stdout=slave, stderr=slave) as pi:
    try:
        while pi.poll() is None:
            readable, _, _ = select.select([0, master], [], [], 0.2)
            if master in readable:
                drain()
            if 0 in readable:
                data = os.read(0, 4096)
                if not data:  # Closing the test's pipe tears down only our own child.
                    break
                os.write(master, data)
    finally:
        if pi.poll() is None:
            pi.terminate()
            try:
                pi.wait(timeout=5)
            except subprocess.TimeoutExpired:
                pi.kill()
        pi.wait()
        while capture and select.select([master], [], [], 0)[0]:
            drain()
        os.close(master)
        os.close(slave)
sys.exit(pi.returncode)
