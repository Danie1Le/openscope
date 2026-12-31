#include "openscope/server/json_log.hpp"

#include <gmock/gmock.h>
#include <gtest/gtest.h>

#include <nlohmann/json.hpp>  // IWYU pragma: keep (the definition of json)
#include <nlohmann/json_fwd.hpp>
#include <sstream>
#include <string>

namespace openscope {
namespace {

TEST(JsonLogTest, WritesOneJsonObjectPerLineWithTimeAndEventFirst) {
  std::ostringstream out;
  JsonLog log(out);

  log.write("connect", {{"peer", "127.0.0.1:4000"}, {"session", 7}});
  log.write("listening");

  // POSIX extended regular expressions (gtest on Linux): no `\d`.
  EXPECT_THAT(out.str(),
              testing::MatchesRegex(
                  R"(\{"time":"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z",)"
                  R"("event":"connect","peer":"127\.0\.0\.1:4000","session":7\})"
                  "\n"
                  R"(\{"time":"[^"]+","event":"listening"\})"
                  "\n"));
}

// Text from a client or the OS cannot break a line or the JSON around it.
TEST(JsonLogTest, EscapesTextAndReplacesInvalidUtf8) {
  std::ostringstream out;
  JsonLog log(out);

  log.write("error", {{"error", "a\"b\nc\xff"}, {"cut", "\xe2\x82-\xe2\x82"}});

  const std::string text = out.str();
  EXPECT_EQ(text.find('\n'), text.size() - 1);
  const nlohmann::json event = nlohmann::json::parse(text);
  EXPECT_EQ(event["error"], "a\"b\nc\xef\xbf\xbd");  // U+FFFD
  // One for each character cut short, not one a byte.
  EXPECT_EQ(event["cut"], "\xef\xbf\xbd-\xef\xbf\xbd");
}

// A terminal acts on DEL and on the C1 controls (U+0080 to U+009F), so a log read there must not
// hold them as they came from a client.
TEST(JsonLogTest, WritesCharactersOutsidePrintableAsciiAsEscapes) {
  std::ostringstream out;
  JsonLog log(out);
  const std::string origin = "\x7f\xc2\x9b\xc3\xa9\xf0\x9f\x98\x80";  // DEL, U+9B, U+E9, U+1F600

  log.write("refuse", {{"origin", origin}, {"invalid", "\xff"}});

  const std::string text = out.str();
  EXPECT_THAT(text, testing::EndsWith(R"("origin":"\u007f\u009b\u00e9\ud83d\ude00",)"
                                      R"("invalid":"\ufffd"})"
                                      "\n"));
  EXPECT_EQ(nlohmann::json::parse(text)["origin"], origin);
}

}  // namespace
}  // namespace openscope
