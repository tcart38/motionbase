"""Apply MotionBase's network policy to every yt-dlp connection, including redirects and fragments."""
import ipaddress
import os
import sys

policy = sys.argv.pop(1)
networks = [] if policy == "--allow-private" else [ipaddress.ip_network(cidr) for cidr in policy.split(",")]


def guard(event, args):
    if event == "socket.connect":
        # Only accept numeric endpoints from the HTTP client's resolver. Never
        # resolve a hostname again between the check and the socket connection.
        try:
            address = ipaddress.ip_address(args[1][0])
        except (ValueError, TypeError, IndexError):
            raise PermissionError("Unresolved import address")
        address = getattr(address, "ipv4_mapped", None) or address
        if any(address in network for network in networks):
            raise PermissionError("Private network imports are disabled")
    elif event == "subprocess.Popen":
        # External downloaders don't use Python sockets. Permit local postprocessing only.
        executable, argv = args[:2]
        if os.path.basename(os.fsdecode(executable)) not in ("ffmpeg", "ffprobe") or any(
            "://" in os.fsdecode(arg) for arg in argv
        ):
            raise PermissionError("External downloaders are disabled")


sys.addaudithook(guard)
sys.modules["curl_cffi"] = None  # native networking bypasses socket.connect
import yt_dlp

yt_dlp.main()
