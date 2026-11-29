#include "openscope/server/session_link.hpp"

#include <boost/asio/any_io_executor.hpp>
#include <boost/asio/post.hpp>
#include <boost/asio/strand.hpp>
#include <cstdint>
#include <format>
#include <functional>
#include <memory>
#include <nlohmann/json.hpp>  // IWYU pragma: keep (the definition of ordered_json)
#include <nlohmann/json_fwd.hpp>
#include <optional>
#include <string>
#include <string_view>
#include <utility>

#include "openscope/instrument.hpp"
#include "openscope/server/json_log.hpp"

namespace openscope {

namespace asio = boost::asio;

SessionLink::SessionLink(const ConnectionContext& context, asio::any_io_executor io,
                         std::string peer)
    : instrument_(context.instrument),
      log_(context.log),
      io_(std::move(io)),
      peer_(std::move(peer)),
      strand_(std::make_unique<Strand>(asio::make_strand(*context.execution))),
      session_(instrument_->open_session([strand = *strand_](std::function<void()> work) {
        asio::post(strand, std::move(work));
      })) {}

void log_refusal(JsonLog& log, std::string_view peer, std::string_view reason,
                 const nlohmann::ordered_json& fields) {
  nlohmann::ordered_json named = {{"peer", peer}, {"reason", reason}};
  named.update(fields);
  log.write("refuse", named);
}

void SessionLink::log(std::string_view event, const nlohmann::ordered_json& fields) const {
  nlohmann::ordered_json named = {{"session", static_cast<std::uint64_t>(session_)},
                                  {"peer", peer_}};
  named.update(fields);
  log_->write(event, named);
}

void SessionLink::execute(std::string line,
                          std::function<void(std::optional<std::string>)> on_reply) {
  if (!*open_) {
    return;
  }
  if (line.size() > Instrument::kMaxLineLength) {
    log("error", {{"error", std::format("line longer than {} bytes", Instrument::kMaxLineLength)}});
  }
  asio::post(*strand_, [instrument = instrument_, session = session_, io = io_, open = open_,
                        line = std::move(line), on_reply = std::move(on_reply)]() mutable {
    instrument->execute(session, line,
                        [io = std::move(io), open = std::move(open),
                         on_reply = std::move(on_reply)](std::optional<std::string> reply) mutable {
                          asio::post(io, [open = std::move(open), on_reply = std::move(on_reply),
                                          reply = std::move(reply)]() mutable {
                            if (*open) {  // Read and written on the I/O thread only.
                              on_reply(std::move(reply));
                            }
                          });
                        });
  });
}

void SessionLink::end() {
  if (!*open_) {
    return;
  }
  *open_ = false;
  // On the strand, after the line it may be running, which needs the Session open.
  asio::post(*strand_, [instrument = instrument_, session = session_] {
    instrument->close_session(session);
  });
  // A strand must not outlive the server's thread pool, and the io_context may hold the
  // connection longer. The Session's Resumer keeps its own copy until close_session runs, which
  // the server waits for when it joins the pool.
  strand_.reset();
}

}  // namespace openscope
