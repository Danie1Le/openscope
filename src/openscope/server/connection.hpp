#pragma once

#include <cstddef>
#include <nlohmann/json.hpp>  // IWYU pragma: keep (the definition of ordered_json)
#include <nlohmann/json_fwd.hpp>
#include <string_view>

#include "openscope/instrument.hpp"
#include "openscope/server/json_log.hpp"

namespace openscope {

/// The most bytes of one line, terminator included, that a connection keeps: a TCP connection cuts
/// a longer line short, and a WebSocket connection closes on a longer message (#90). Two more than
/// the longest line the Instrument runs: a kept line that loses its `\r\n` or `\r` must still be
/// over the limit when the real line is, so the Instrument rejects every line that is too long.
inline constexpr std::size_t kKeptLineLength = Instrument::kMaxLineLength + 2;

/// How many bytes a connection takes in ahead of the line it runs before it stops reading (4 KB):
/// enough that a client's disconnect behind a held line is seen at once, few enough that a client
/// that sends faster than it reads is slowed by TCP instead of filling memory.
inline constexpr std::size_t kReadAheadBytes = 4096;

/// Writes a `refuse` event: a client turned away before it had a Session, with its `peer`, the
/// `reason` and then `fields`.
void log_refusal(JsonLog& log, std::string_view peer, std::string_view reason,
                 const nlohmann::ordered_json& fields = nlohmann::ordered_json::object());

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
