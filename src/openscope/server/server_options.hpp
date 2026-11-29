#pragma once

#include <chrono>
#include <cstdint>
#include <string>
#include <vector>

namespace openscope {

/// How a ScpiServer's clients send lines and get replies.
enum class Transport : std::uint8_t {
  /// Raw TCP, as scripts and PyVISA speak it (#13): a line ends at `\n`, and so does each reply.
  kTcp,
  /// WebSocket, as the web display speaks it (ADR 0001, #90): each text message is a line, and
  /// each reply is one binary message.
  kWebSocket,
};

/// Where a ScpiServer listens, for which transport, and when it gives up on a silent client. The
/// defaults are the engine's.
struct ServerOptions {
  Transport transport = Transport::kTcp;
  /// The local address to listen on. Loopback by default, so the instrument is not reachable from
  /// the network unless asked for (spec #1, story 81).
  std::string address = "127.0.0.1";
  /// The TCP port; 0 picks a free one (ScpiServer::port says which).
  std::uint16_t port = 5025;
  /// How long a Session may go without a command or a reply before its connection is closed.
  std::chrono::milliseconds idle_timeout = std::chrono::minutes(5);
  /// For Transport::kWebSocket: the `Origin` header values an upgrade request may carry, compared
  /// exactly. A browser always sends the origin of the page that opens the WebSocket, and a page
  /// cannot forge it, so this keeps other sites' pages from driving the instrument through the
  /// user's browser (cross-site WebSocket hijacking). The default is the web display's dev server.
  std::vector<std::string> allowed_origins = {"http://localhost:5173", "http://127.0.0.1:5173"};
};

}  // namespace openscope
