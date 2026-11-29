#pragma once

#include <array>
#include <boost/asio/ip/tcp.hpp>
#include <cstdint>
#include <memory>
#include <optional>
#include <string>
#include <string_view>

#include "openscope/server/connection.hpp"
#include "openscope/server/idle_timer.hpp"
#include "openscope/server/session_link.hpp"

namespace openscope {

/// The transport of one SCPI client over TCP: its socket, the Session it is served (the Session is
/// the state; this is only how it is reached) and its idle timer (#13). A line ends at `\n`, and an
/// optional `\r` before it is dropped; a line longer than Instrument::kMaxLineLength is passed on
/// cut short, so the Instrument rejects it with -363. Lines run one at a time: the next is taken
/// from the received bytes only once the one before has replied and the reply is written, so a
/// client that sends faster than it reads is slowed by TCP instead of filling memory. A reply goes
/// back as one line ending in `\n`.
///
/// Every member runs on the I/O thread, the socket's executor.
class TcpConnection : public Connection, public std::enable_shared_from_this<TcpConnection> {
 public:
  /// Opens a Session for the client at `peer` on `socket`, a connection just accepted.
  TcpConnection(const ConnectionContext& context, boost::asio::ip::tcp::socket socket,
                std::string peer);

  // Pending I/O refers to it.
  TcpConnection(const TcpConnection&) = delete;
  TcpConnection& operator=(const TcpConnection&) = delete;
  TcpConnection(TcpConnection&&) = delete;
  TcpConnection& operator=(TcpConnection&&) = delete;
  ~TcpConnection() override = default;

  /// Logs the connect and starts reading lines. Call once.
  void start() override;

  /// Ends the Session (dropping a line it has held) and closes the socket, once. The event is
  /// logged after the socket closes (#72): a client or a tool that acts on the event must find the
  /// connection already closed.
  void close(std::string_view reason) override;

  /// Whether it has closed.
  [[nodiscard]] bool closed() const override { return closed_; }

 private:
  /// Where the connection is with its current line.
  enum class Stage : std::uint8_t {
    /// Assembling the next line from the bytes received.
    kAssembling,
    /// The line is in the Instrument and has not replied: the idle timer is off.
    kExecuting,
    /// The reply is being written; the next line waits for it, but the idle timer runs.
    kWriting,
  };

  /// Reads more bytes unless a chunk's worth is already waiting. It keeps reading while a line
  /// waits for its reply, so a disconnect ends the wait at once.
  ///
  /// shortcut: a client that sends a chunk's worth behind a held line and then disconnects is
  /// seen only when the line ends (the Single completes, or `STOP`, `RUN` or `*RST` from any
  /// client); peeking for the close without reading would need a platform-specific poll.
  void read();
  /// Unless a line is running, moves received bytes into the line being assembled and runs it
  /// once its `\n` has arrived. Then reads more.
  void run_next_line();
  /// Runs the assembled line in the Session; its reply comes back later, to `reply`.
  void run_line();
  /// Writes the reply to the line that ran, if it has one, then runs the next line.
  void reply(std::optional<std::string> text);
  /// Closes the connection after the idle timeout unless a command or reply comes first.
  void arm_idle_timer();

  boost::asio::ip::tcp::socket socket_;
  IdleTimer idle_timer_;
  SessionLink link_;
  /// What one read receives into.
  std::array<char, kReadAheadBytes> chunk_{};
  /// Bytes received and not yet taken into a line: less than two chunks.
  std::string received_;
  /// The line being assembled, cut at kKeptLineLength bytes.
  std::string line_;
  /// The reply being written, without its `\n`.
  std::string output_;
  Stage stage_ = Stage::kAssembling;
  bool reading_ = false;
  bool closed_ = false;
};

}  // namespace openscope
