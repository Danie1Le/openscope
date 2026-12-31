#pragma once

#include <boost/asio/any_io_executor.hpp>
#include <cstddef>
#include <cstdint>
#include <memory>
#include <nlohmann/json.hpp>  // IWYU pragma: keep (the definition of ordered_json)
#include <nlohmann/json_fwd.hpp>
#include <optional>
#include <string>
#include <string_view>

#include "openscope/instrument.hpp"
#include "openscope/server/idle_timer.hpp"
#include "openscope/server/json_log.hpp"
#include "openscope/server/session_link.hpp"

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

/// Writes a `refuse` event: a client turned away, before it had a Session or because it does not
/// speak SCPI, with its `peer`, the `reason` and then `fields`.
void log_refusal(JsonLog& log, std::string_view peer, std::string_view reason,
                 const nlohmann::ordered_json& fields = nlohmann::ordered_json::object());

/// One client of a ScpiServer and the Session it is served, whatever its transport: the lifecycle
/// every transport shares, so the idle and close rules exist once (#13, #72, #90). A transport
/// derives from it and does all the socket I/O itself; this class says when:
///
/// - The transport reads a line and hands it to `run_line`. The idle timer is off while the
///   Instrument has the line (a Session waiting on `*OPC?` is never idle), and when the reply comes
///   back on the I/O thread the timer restarts and the transport's `handle_reply` writes it.
/// - `close` ends the Session, has the transport close its socket (`close_socket`), and only then
///   logs, so a client that acts on the event finds the connection closed (#72).
///
/// Every member is called on the I/O thread, the socket's executor.
class Connection : public std::enable_shared_from_this<Connection> {
 public:
  // Pending I/O and timers refer to it.
  Connection(const Connection&) = delete;
  Connection& operator=(const Connection&) = delete;
  Connection(Connection&&) = delete;
  Connection& operator=(Connection&&) = delete;
  virtual ~Connection() = default;

  /// Starts serving the client. Call once.
  virtual void start() = 0;

  /// Ends the client's Session, if it has one (dropping a line it has held), closes the socket at
  /// once, then logs `disconnect` with `reason` (`refuse`, before a Session was opened); does
  /// nothing once closed.
  void close(std::string_view reason) { close_and_log(reason, nlohmann::ordered_json::object()); }

  /// Whether the socket is closed, so the connection no longer counts toward the client limit.
  [[nodiscard]] bool closed() const { return state_ == State::kClosed; }

  /// Whether a client is using the instrument through the connection; while not, the server may
  /// close it to make room for a new client. Its first line that is not empty decides, once, when
  /// it starts: text (scpi::ascii::is_text), even with a SCPI error, means in use; a line with any
  /// other byte means never in use, whatever follows. Lines after the first do not count, because
  /// binary data can hold a line of text by chance. A finished WebSocket upgrade decides nothing.
  [[nodiscard]] bool in_use() const { return first_line_is_text_.value_or(false); }

 protected:
  /// A connection to the client at `peer`, served on `io`, the socket's executor.
  Connection(const ConnectionContext& context, boost::asio::any_io_executor io, std::string peer);

  /// Opens the client's Session and logs `connect`: at once over TCP, once the upgrade is accepted
  /// over WebSocket. Call once.
  void open_session();

  /// Whether no more lines run: the Session has ended (the socket stays open while a WebSocket
  /// closing handshake runs) or the connection has closed.
  [[nodiscard]] bool ending() const { return state_ != State::kOpen; }

  /// Closes the connection with `reason` once the idle timeout passes, unless a line or another
  /// restart comes first.
  void arm_idle_timer(std::string reason = "idle timeout");

  /// Runs `line`, without its terminator, in the Session; `handle_reply` gets its reply later.
  void run_line(std::string line);

  /// Ends the Session now and leaves the socket open, for a WebSocket's closing handshake.
  void end_session();

  /// `close`, with `fields` added to the log event after the reason.
  void close_and_log(std::string_view reason, const nlohmann::ordered_json& fields);

  /// `close` for a client that has a Session but does not speak SCPI: logs `refuse` with `reason`
  /// after the Session's `disconnect`. Call before the connection has closed.
  void refuse(std::string_view reason);

  /// The transport's part of a reply: writes `text`, the reply to the line that ran, if it has one,
  /// then goes on with the next line. Called on the I/O thread with the idle timer running again;
  /// never once the Session has ended.
  virtual void handle_reply(std::optional<std::string> text) = 0;

  /// The transport's part of closing: closes the socket at once.
  virtual void close_socket() = 0;

  /// This connection as its transport's type, for the transport's own handlers.
  template <typename Transport>
  std::shared_ptr<Transport> shared_as() {
    return std::static_pointer_cast<Transport>(shared_from_this());
  }

 private:
  /// How far the connection is from closed.
  enum class State : std::uint8_t {
    /// Serving lines, or not yet upgraded.
    kOpen,
    /// The Session has ended; the socket is still open.
    kEnding,
    /// The socket is closed.
    kClosed,
  };

  ConnectionContext context_;
  boost::asio::any_io_executor io_;
  std::string peer_;
  IdleTimer idle_timer_;
  /// The client's Session, once opened.
  std::unique_ptr<SessionLink> link_;
  State state_ = State::kOpen;
  /// Whether the first line that is not empty was text; nullopt until there is one.
  std::optional<bool> first_line_is_text_;
};

}  // namespace openscope
