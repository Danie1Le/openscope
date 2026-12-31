OpenScope engine @VERSION@ for Linux @ARCH@

openscope-engine is a software oscilloscope. It samples simulated signals, captures and
measures them, and answers SCPI commands over TCP.

It needs 64-bit Linux on @ARCH@ with glibc @GLIBC@ or later, such as Ubuntu 24.04 or
Debian 13. `ldd --version` prints your glibc version. There is nothing else to install.
On Windows, run the x86_64 file in WSL with one of those systems.

Start it in this folder. Ctrl+C stops it.

    ./openscope-engine

It listens on 127.0.0.1, port 5025, and writes its log to the terminal. Ask it for its
name from a second terminal, in bash:

    exec 3<>/dev/tcp/127.0.0.1/5025
    echo '*IDN?' >&3; head -n 1 <&3

It answers OpenScope,OS-4,000001,@VERSION@

The engine has no authentication. By default only programs on this computer can reach it;
keep it that way unless you trust everyone on the network you open it to with --address.

    ./openscope-engine --help    lists the options

Commands: https://github.com/Danie1Le/openscope/blob/@COMMIT@/docs/scpi-reference.md
Source:   https://github.com/Danie1Le/openscope/tree/@COMMIT@

LICENSE is OpenScope's own license (MIT). THIRD-PARTY-LICENSES.txt has the licenses of the
code linked into the program.
