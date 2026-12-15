import json
import os
import pty
import select
import signal
import subprocess
import sys
import termios
import time

node, cli, preload, sandbox_id, terminal_id, open_marker = sys.argv[1:7]

master, slave = pty.openpty()
try:
    proc = subprocess.Popen(
        [
            node,
            '--import',
            'tsx',
            '--import',
            preload,
            cli,
            'ssh',
            sandbox_id,
            '--terminal',
            terminal_id,
        ],
        stdin=slave,
        stdout=slave,
        stderr=slave,
        close_fds=True,
    )

    def drain():
        while True:
            ready, _, _ = select.select([master], [], [], 0)
            if not ready:
                return
            try:
                if not os.read(master, 4096):
                    return
            except OSError:
                return

    deadline = time.monotonic() + 15
    raw_observed = False
    socket_opened = False
    while time.monotonic() < deadline and proc.poll() is None:
        drain()
        lflag = termios.tcgetattr(slave)[3]
        raw_observed = not (lflag & termios.ICANON)
        socket_opened = os.path.exists(open_marker)
        if raw_observed and socket_opened:
            break
        time.sleep(0.02)

    if proc.poll() is None and raw_observed and socket_opened:
        os.kill(proc.pid, signal.SIGTERM)

    timeout = False
    try:
        code = proc.wait(timeout=5)
    except subprocess.TimeoutExpired:
        timeout = True
        proc.kill()
        code = proc.wait()
    drain()
    lflag = termios.tcgetattr(slave)[3]
    print(
        json.dumps(
            {
                'code': code,
                'raw_observed': raw_observed,
                'socket_opened': socket_opened,
                'timeout': timeout,
                'canonical': bool(lflag & termios.ICANON),
                'echo': bool(lflag & termios.ECHO),
            }
        )
    )
finally:
    os.close(master)
    os.close(slave)
