#include "openscope/server/connection.hpp"

#include <nlohmann/json.hpp>  // IWYU pragma: keep (the definition of ordered_json)
#include <nlohmann/json_fwd.hpp>
#include <string_view>

#include "openscope/server/json_log.hpp"

namespace openscope {

void log_refusal(JsonLog& log, std::string_view peer, std::string_view reason,
                 const nlohmann::ordered_json& fields) {
  nlohmann::ordered_json named = {{"peer", peer}, {"reason", reason}};
  named.update(fields);
  log.write("refuse", named);
}

}  // namespace openscope
