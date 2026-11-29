#pragma once

#include <boost/asio/any_io_executor.hpp>
#include <boost/asio/strand.hpp>
#include <boost/asio/thread_pool.hpp>
#include <chrono>
#include <cstddef>
#include <functional>
#include <memory>
#include <nlohmann/json.hpp>  // IWYU pragma: keep (the definition of ordered_json)
#include <nlohmann/json_fwd.hpp>
#include <optional>
#include <string>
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

/// What every connection of one server shares, whatever its transport: the Instrument its
/// Sessions are on, the thread pool their lines run on, the log and the idle timeout. All of it
/// outlives the connections' Sessions (the server joins the pool before it goes).
struct ConnectionContext {
  Instrument* instrument = nullptr;
  boost::asio::thread_pool* execution = nullptr;
  JsonLog* log = nullptr;
  std::chrono::milliseconds idle_timeout{};
};

/// One client's Session as its connection serves it, whatever the transport: how a line gets
/// from the connection's I/O thread to the Instrument and its reply back (#13, #67). Each Session's
/// lines run one at a time, in order, on a strand of its own on the server's thread pool, so
/// Sessions run in parallel and the I/O thread never waits on a line; a held line also carries on
/// on that strand, never on the thread that ended the operation (the live pipeline's processing
/// thread). Replies are posted back to the I/O thread, which owns the connection.
///
/// Every member is called on the I/O thread.
class SessionLink {
 public:
  /// Opens a Session on `context.instrument` whose lines run on a new strand of
  /// `context.execution` and whose replies come back on `io`, the connection's executor. `peer`
  /// names the client in the log.
  SessionLink(const ConnectionContext& context, boost::asio::any_io_executor io, std::string peer);

  // Lines in flight refer to the strand it owns.
  SessionLink(const SessionLink&) = delete;
  SessionLink& operator=(const SessionLink&) = delete;
  SessionLink(SessionLink&&) = delete;
  SessionLink& operator=(SessionLink&&) = delete;
  ~SessionLink() = default;

  /// Writes `event` to the log for this client: its Session and peer, then `fields`.
  void log(std::string_view event,
           const nlohmann::ordered_json& fields = nlohmann::ordered_json::object()) const;

  /// Runs `line`, without its terminator, on the Session's strand after the lines before it; one
  /// longer than Instrument::kMaxLineLength is logged as an error first (the Instrument rejects
  /// it with -363). `on_reply` gets the line's reply, nullopt if it has none, on the I/O thread
  /// once the line ends, which a line held by `*OPC?` may do much later; whatever it holds lives
  /// until then, or until `end` drops the held line. Does nothing after `end`.
  void execute(std::string line, std::function<void(std::optional<std::string>)> on_reply);

  /// Ends the Session, when the client goes, once the line running on its strand (if any) has
  /// finished: a line it holds is dropped, and no `on_reply` runs from now on, not even for a reply
  /// already on its way to the I/O thread. Does nothing the second time.
  void end();

 private:
  using Strand = boost::asio::strand<boost::asio::thread_pool::executor_type>;

  Instrument* instrument_;
  JsonLog* log_;
  boost::asio::any_io_executor io_;
  std::string peer_;
  /// Where the Session's lines run, one at a time; empty once it has ended.
  std::unique_ptr<Strand> strand_;
  SessionId session_;
  /// Whether the Session is open, as the replies posted to the I/O thread see it: false from `end`
  /// on. Touched on the I/O thread only.
  std::shared_ptr<bool> open_ = std::make_shared<bool>(true);
};

}  // namespace openscope
