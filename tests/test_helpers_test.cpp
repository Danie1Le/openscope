// The shared test helpers that are not tested where they are used: eventually, padded, send_live,
// advance_in_steps, float32_reply, measurement_index, rising_block, HandedOn, events_named,
// first_event and admitted.

#include <gmock/gmock.h>
#include <gtest/gtest-spi.h>
#include <gtest/gtest.h>

#include <chrono>
#include <cstddef>
#include <cstdint>
#include <memory>
#include <nlohmann/json.hpp>  // IWYU pragma: keep (the definition of json)
#include <nlohmann/json_fwd.hpp>
#include <optional>
#include <span>
#include <string>
#include <string_view>
#include <thread>
#include <utility>
#include <vector>

#include "binary_block.hpp"
#include "capture_blocks.hpp"
#include "eventually.hpp"
#include "instrument_fixture.hpp"
#include "measurement_fixture.hpp"
#include "openscope/capture.hpp"
#include "openscope/capture_assembler.hpp"
#include "openscope/measurement.hpp"
#include "openscope/sample_block.hpp"
#include "openscope/sample_clock.hpp"
#include "openscope/server/scpi_server.hpp"
#include "scpi_session.hpp"
#include "server_fixture.hpp"

namespace openscope::test {
namespace {

TEST(EventuallyTest, PollsUntilTheConditionHolds) {
  int polls = 0;

  EXPECT_TRUE(eventually([&] { return ++polls == 3; }));
  EXPECT_EQ(polls, 3);
}

TEST(EventuallyTest, GivesUpAfterItsPatience) {
  const auto started = std::chrono::steady_clock::now();

  EXPECT_FALSE(eventually([] { return false; }, std::chrono::milliseconds(20)));
  const auto waited = std::chrono::steady_clock::now() - started;
  EXPECT_GE(waited, std::chrono::milliseconds(20));
  EXPECT_LT(waited, kPatience / 2);  // Its own patience, not the default.
}

TEST(PaddedTest, PadsWithSpacesToTheLength) {
  EXPECT_EQ(padded("*IDN?", 8), "*IDN?   ");
  EXPECT_EQ(padded("*IDN?", 5), "*IDN?");
}

// Untriggered DC captures of 10 samples, one every 10 sample indexes from 0: the latest capture
// shows how far the clock went.
TEST_F(UntriggeredDcFixture, AdvanceInStepsTakesAsManySamplesAsOneAdvance) {
  session.send("ACQ:POIN 10");

  advance_in_steps(instrument, 25, 7);

  // The capture of samples 20 to 29 completes at sample 29, exactly 5 samples on from 25.
  EXPECT_EQ(first_index(instrument), 10U);
  instrument.advance(4);
  EXPECT_EQ(first_index(instrument), 10U);
  instrument.advance(1);
  EXPECT_EQ(first_index(instrument), 20U);
}

TEST_F(UntriggeredDcFixture, Float32ReplyIsTheDecodedBlock) {
  session.send("ACQ:POIN 4;:SOUR1:OFFS 0.5;:WAV:FORM REAL");
  instrument.advance(4);

  EXPECT_EQ(float32_reply(session, "WAV:DATA?"), std::vector<float>(4, 0.5F));
  EXPECT_NONFATAL_FAILURE((void)float32_reply(session, "*IDN?"), "not a definite-length block");
}

TEST_F(UntriggeredDcFixture, SendLiveRepliesALineThatEndsAtOnce) {
  EXPECT_EQ(session.send_live("ACQ:POIN 4;POIN?"), "4");
}

// The line ends on the thread that completes the Single, after send_live has begun to wait.
TEST_F(UntriggeredDcFixture, SendLiveWaitsForALineThatEndsOnAnotherThread) {
  session.send("ACQ:POIN 4");
  const std::jthread single_taker([&] {
    std::this_thread::sleep_for(std::chrono::milliseconds(50));
    instrument.advance(4);
  });

  EXPECT_EQ(session.send_live("SING;*OPC?"), "1");
}

TEST_F(UntriggeredDcFixture, SendLiveFailsALineThatNeverEnds) {
  session.send("TRIG:MODE NORM");
  std::optional<std::string> reply;

  EXPECT_NONFATAL_FAILURE(reply = session.send_live("SING;*OPC?", std::chrono::milliseconds(50)),
                          "has not ended");
  EXPECT_EQ(reply, std::nullopt);
  session.close();  // Drops the held line.
}

TEST(RisingBlockTest, CarriesEachSampleIndexOnChannelOne) {
  const SampleBlock block = rising_block(5, 3);

  EXPECT_EQ(block.first_index, 5U);
  EXPECT_EQ(block.count, 3U);
  EXPECT_THAT(block.channels[0], testing::ElementsAre(5.0F, 6.0F, 7.0F));
  EXPECT_TRUE(block.channels[1].empty());
}

TEST(HandedOnTest, KeepsEveryCaptureInOrder) {
  HandedOn handed_on;
  const CaptureSink sink = handed_on.sink();
  const auto capture_at = [](SampleIndex first_index) {
    Capture capture;
    capture.first_index = first_index;
    return std::make_shared<const Capture>(std::move(capture));
  };
  const std::shared_ptr<const Capture> first = capture_at(8);
  const std::shared_ptr<const Capture> second = capture_at(2);

  sink(first);
  sink(second);

  EXPECT_THAT(handed_on.captures, testing::ElementsAre(first, second));
  EXPECT_THAT(handed_on.first_indexes(), testing::ElementsAre(8U, 2U));
}

TEST(MeasurementIndexTest, IsThePositionOfTheMnemonicInMeasurements) {
  const std::span<const Measurement> all = measurements();
  const std::size_t vpp = measurement_index("VPP");
  const std::size_t fall_time = measurement_index("FALLtime");
  ASSERT_LT(vpp, all.size());
  ASSERT_LT(fall_time, all.size());

  EXPECT_EQ(all[vpp].mnemonic, "VPP");
  EXPECT_EQ(all[fall_time].mnemonic, "FALLtime");
}

TEST(MeasurementIndexTest, FailsTheTestForAnUnknownMnemonic) {
  std::size_t index = 0;

  EXPECT_NONFATAL_FAILURE(index = measurement_index("FREQ"), "no measurement FREQ");
  EXPECT_EQ(index, measurements().size());
}

TEST(ServerEventsTest, EventsNamedKeepsThoseOfTheNameInOrderAndFirstEventTakesTheFirst) {
  const std::vector<nlohmann::json> events = {{{"event", "connect"}, {"session", 1}},
                                              {{"event", "refuse"}, {"session", 2}},
                                              {{"event", "connect"}, {"session", 3}}};

  const std::vector<nlohmann::json> connects = events_named(events, "connect");

  ASSERT_EQ(connects.size(), 2U);
  EXPECT_EQ(connects[0]["session"], 1);
  EXPECT_EQ(connects[1]["session"], 3);
  EXPECT_EQ(first_event(events, "connect")["session"], 1);
  EXPECT_TRUE(first_event(events, "disconnect").is_null());
}

TEST(ServerEventsTest, ParseEventsReadsOneObjectPerLineAndSkipsOtherText) {
  const std::vector<nlohmann::json> events = parse_events(
      "Usage: openscope-engine\n{\"event\":\"listening\",\"port\":5025}\n[1]\n\n"
      "{\"event\":\"stopping\"}\n");

  ASSERT_EQ(events.size(), 2U);
  EXPECT_EQ(events[0]["port"], 5025);
  EXPECT_EQ(events[1]["event"], "stopping");
}

/// A client every server admits on its second try, counting the clients made.
struct SecondTryClient {
  explicit SecondTryClient(std::uint16_t /*port*/) { ++made; }
  [[nodiscard]] static std::optional<std::string> query(std::string_view /*line*/) {
    return made % 2 == 0 ? std::optional<std::string>("OpenScope") : std::nullopt;
  }
  static inline int made = 0;
};

TEST(AdmittedTest, RetriesUntilAClientIsAdmittedAndAllAdmittedFillsTheServer) {
  SecondTryClient::made = 0;

  EXPECT_NE(admitted<SecondTryClient>(0), nullptr);
  EXPECT_EQ(SecondTryClient::made, 2);
  EXPECT_EQ(all_admitted<SecondTryClient>(0).size(), ScpiServer::kMaxClients);
  EXPECT_EQ(SecondTryClient::made, 2 + 2 * static_cast<int>(ScpiServer::kMaxClients));
}

}  // namespace
}  // namespace openscope::test
