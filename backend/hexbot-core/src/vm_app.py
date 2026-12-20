"""Runs inside the bots' Linux VM. One launch or one connection per invocation."""
import os
import re
import signal
import socket
import subprocess
import sys
import threading
import time
from pathlib import Path

action, port, marker = sys.argv[1:4]
address = ("127.0.0.1", int(port))


def listener():
    # A port can be reused after an app stops. Check the listening process,
    # including children of a launcher such as npm, on every connection.
    rows = subprocess.check_output(
        ["ss", "-H", "-ltnp", "sport = :" + port], text=True
    ).splitlines()
    if len(rows) != 1 or rows[0].split()[3] != "127.0.0.1:" + port:
        return False
    for pid in re.findall(r"pid=(\d+)", rows[0]):
        try:
            env = Path(f"/proc/{pid}/environ").read_bytes().split(b"\0")
            if ("HEXBOT_VM_APP=" + marker).encode() in env:
                return True
        except OSError:
            pass
    return False


def start():
    with socket.socket() as probe:
        # A stopped HTTP server can leave connections in TIME_WAIT.
        probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            probe.bind(address)
        except OSError:
            sys.exit("That port is busy. Choose another port.")
    # vm_line starts a private session. Staying in it lets Stop during
    # startup end the whole tree, including npm's children. Never leave a
    # growing log file open for the lifetime of an unattended service.
    group = os.getpgrp()
    signal.signal(signal.SIGHUP, signal.SIG_IGN)
    process = subprocess.Popen(
        ["bash", "-c", sys.argv[4]],
        env=dict(os.environ, HEXBOT_VM_APP=marker, HOST=address[0], PORT=port),
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    deadline = time.monotonic() + 20
    while process.poll() is None and time.monotonic() < deadline:
        if listener():
            print(f"Running on 127.0.0.1:{port}. To stop this app on vm: kill -TERM -- -{group}")
            return
        time.sleep(0.1)
    print(
        f"Start a foreground service listening on 127.0.0.1:{port} within 20 seconds. "
        "Run the command without service_port to diagnose startup errors.",
        file=sys.stderr, flush=True,
    )
    # Only the private group created by vm_line belongs to this launch.
    if os.getsid(0) == group:
        os.killpg(group, signal.SIGTERM)
    sys.exit(1)


def relay():
    with socket.create_connection(address, timeout=5) as conn:
        conn.settimeout(None)
        if not listener():
            sys.exit(1)
        os.write(1, b"1")

        def upload():
            while data := os.read(0, 65536):
                conn.sendall(data)
            conn.shutdown(socket.SHUT_WR)

        threading.Thread(target=upload, daemon=True).start()
        while data := conn.recv(65536):
            sys.stdout.buffer.write(data)
            sys.stdout.buffer.flush()


if action == "start":
    start()
elif not listener():
    sys.exit(1)
elif action == "connect":
    relay()
