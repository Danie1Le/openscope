#pragma once

#include <string_view>

namespace openscope {

/// One client of a ScpiServer, whatever its transport: what the server needs to start it, count it
/// toward the client limit and close it. Every member is called on the server's I/O thread.
class Connection {
 public:
  Connection() = default;
  Connection(const Connection&) = delete;
  Connection& operator=(const Connection&) = delete;
  Connection(Connection&&) = delete;
  Connection& operator=(Connection&&) = delete;
  virtual ~Connection() = default;

  /// Starts serving the client. Call once.
  virtual void start() = 0;

  /// Ends the client's Session, if it has one (dropping a line it has held), and closes the socket
  /// at once, then logs why; does nothing once closed. The event is logged after the socket closes
  /// (#72): a client or a tool that acts on the event must find the connection already closed.
  virtual void close(std::string_view reason) = 0;

  /// Whether the socket is closed, so the connection no longer counts toward the client limit.
  [[nodiscard]] virtual bool closed() const = 0;
};

}  // namespace openscope
