#include "openscope/instrument.hpp"

#include <gmock/gmock.h>
#include <gtest/gtest.h>

#include <chrono>
#include <cstddef>
#include <cstdint>
#include <optional>
#include <stdexcept>
#include <string>

#include "instrument_fixture.hpp"
#include "openscope/scpi_error.hpp"
#include "openscope/session.hpp"
#include "scpi_session.hpp"

namespace openscope {
namespace {

using test::kInputBufferOverrunReply;
using test::kNoErrorReply;
using test::kParameterNotAllowedReply;
using test::kQueueOverflowReply;
using test::kSettingsConflictReply;
using test::kSyntaxErrorReply;
using test::kUndefinedHeaderReply;
using test::ScpiSession;
using testing::MatchesRegex;
using testing::Optional;
using testing::StartsWith;

using InstrumentTest = test::InstrumentFixture;

TEST_F(InstrumentTest, IdnReportsManufacturerModelSerialAndVersion) {
  EXPECT_THAT(session.send("*IDN?"),
              Optional(MatchesRegex(R"(OpenScope,OS-4,[^,]+,[0-9]+\.[0-9]+\.[0-9]+)")));
}

/// Whole microseconds since the Unix epoch on the system clock now.
std::int64_t microseconds_since_epoch() {
  return std::chrono::duration_cast<std::chrono::microseconds>(
             std::chrono::system_clock::now().time_since_epoch())
      .count();
}

// The wall-clock time, not the sample clock: the display compares it with its own clock (#90).
TEST_F(InstrumentTest, SystClockRepliesWholeMicrosecondsSinceTheUnixEpoch) {
  const std::int64_t before = microseconds_since_epoch();
  const std::string reply = session.send("SYST:CLOC?").value_or("");
  const std::int64_t after = microseconds_since_epoch();

  ASSERT_THAT(reply, MatchesRegex("[1-9][0-9]*"));
  const std::int64_t time = std::stoll(reply);
  EXPECT_GE(time, before);
  EXPECT_LE(time, after);
  EXPECT_EQ(session.next_error(), kNoErrorReply);
}

TEST_F(InstrumentTest, SystClockAcceptsItsLongFormInAnyCase) {
  for (const char* query : {"SYSTem:CLOCk?", "system:clock?", ":SYST:CLOC?"}) {
    EXPECT_THAT(session.send(query), Optional(MatchesRegex("[1-9][0-9]*"))) << query;
  }
}

TEST_F(InstrumentTest, SystClockIsOnlyAQueryAndTakesNoParameter) {
  EXPECT_EQ(session.send("SYST:CLOC"), std::nullopt);
  EXPECT_EQ(session.send("SYST:CLOC? 1"), std::nullopt);

  EXPECT_EQ(session.next_error(), kUndefinedHeaderReply);
  EXPECT_EQ(session.next_error(), kParameterNotAllowedReply);
  EXPECT_EQ(session.next_error(), kNoErrorReply);
}

TEST_F(InstrumentTest, SystErrReportsNoErrorWhenQueueIsEmpty) {
  EXPECT_EQ(session.next_error(), kNoErrorReply);
}

// error_reply builds every SYST:ERR? reply: the code, then the message in double quotes.
TEST(ErrorReplyTest, IsTheCodeThenTheQuotedMessage) {
  EXPECT_EQ(error_reply(kNoError), kNoErrorReply);
  EXPECT_EQ(error_reply(kSettingsConflict), kSettingsConflictReply);
}

TEST_F(InstrumentTest, UnknownHeaderQueuesUndefinedHeaderWithoutReply) {
  EXPECT_EQ(session.send("BOGUS:HEADER"), std::nullopt);

  EXPECT_EQ(session.next_error(), kUndefinedHeaderReply);
  EXPECT_EQ(session.next_error(), kNoErrorReply);
}

TEST_F(InstrumentTest, EachUnknownHeaderQueuesItsOwnError) {
  session.send("BOGUS");
  session.send("BOGUS");

  EXPECT_EQ(session.next_error(), kUndefinedHeaderReply);
  EXPECT_EQ(session.next_error(), kUndefinedHeaderReply);
  EXPECT_EQ(session.next_error(), kNoErrorReply);
}

TEST_F(InstrumentTest, EmptyLineIsIgnored) {
  EXPECT_EQ(session.send(""), std::nullopt);

  EXPECT_EQ(session.next_error(), kNoErrorReply);
}

TEST_F(InstrumentTest, HeadersAreCaseInsensitive) {
  EXPECT_THAT(session.send("*idn?"), Optional(StartsWith("OpenScope,")));
  session.send("bogus");
  EXPECT_EQ(session.send("Syst:Err?"), kUndefinedHeaderReply);
}

TEST_F(InstrumentTest, ClsEmptiesTheErrorQueue) {
  session.send("BOGUS");
  session.send("BOGUS");

  EXPECT_EQ(session.send("*CLS"), std::nullopt);

  EXPECT_EQ(session.next_error(), kNoErrorReply);
}

TEST_F(InstrumentTest, ClsOnAnEmptyQueueQueuesNothing) {
  EXPECT_EQ(session.send("*CLS"), std::nullopt);

  EXPECT_EQ(session.next_error(), kNoErrorReply);
}

TEST_F(InstrumentTest, RstIsAcceptedAndLeavesTheErrorQueueAlone) {
  session.send("BOGUS");

  EXPECT_EQ(session.send("*RST"), std::nullopt);

  EXPECT_EQ(session.next_error(), kUndefinedHeaderReply);
  EXPECT_EQ(session.next_error(), kNoErrorReply);
}

// ADR 0002: each Session owns its error queue.
TEST_F(InstrumentTest, ErrorsGoOnlyToTheCallingSessionsQueue) {
  ScpiSession other{instrument};

  session.send("BOGUS");

  EXPECT_EQ(other.next_error(), kNoErrorReply);
  EXPECT_EQ(session.next_error(), kUndefinedHeaderReply);
}

TEST_F(InstrumentTest, ClsClearsOnlyTheCallingSessionsQueue) {
  ScpiSession other{instrument};
  session.send("BOGUS");
  other.send("BOGUS");

  other.send("*CLS");

  EXPECT_EQ(other.next_error(), kNoErrorReply);
  EXPECT_EQ(session.next_error(), kUndefinedHeaderReply);
}

TEST_F(InstrumentTest, SystErrAcceptsLongFormsAndTheOptionalNextNode) {
  for (const char* query : {"SYSTem:ERRor?", "SYSTEM:ERROR?", "syst:err:next?", "SYST:ERR:NEXT?",
                            ":SYSTem:ERRor:NEXT?"}) {
    session.send("BOGUS");
    EXPECT_EQ(session.send(query), kUndefinedHeaderReply) << query;
  }
}

TEST_F(InstrumentTest, OnlyTheShortAndLongFormsOfAMnemonicMatch) {
  for (const char* query : {"SYSTE:ERR?", "SYS:ERR?", "SYST:ERRO?", "SYST:ERR:NEX?"}) {
    EXPECT_EQ(session.send(query), std::nullopt) << query;
    EXPECT_EQ(session.next_error(), kUndefinedHeaderReply) << query;
  }
}

TEST_F(InstrumentTest, SetterAndQueryFormsAreSeparateCommands) {
  for (const char* header : {"*IDN", "*RST?", "*CLS?", "SYST:ERR"}) {
    EXPECT_EQ(session.send(header), std::nullopt) << header;
    EXPECT_EQ(session.next_error(), kUndefinedHeaderReply) << header;
  }
}

TEST_F(InstrumentTest, CommandsSeparatedBySemicolonsRunInOrderAndRepliesAreJoined) {
  session.send("BOGUS");

  const std::string idn = session.send("*IDN?").value_or("");

  EXPECT_EQ(session.send("SYST:ERR?;*CLS;*IDN?;:SYST:ERR?"),
            std::string(kUndefinedHeaderReply) + ";" + idn + ";" + kNoErrorReply);
}

// A stray CR, as from a script that ends lines with "\r\r\n", is white space, not a syntax error.
TEST_F(InstrumentTest, CarriageReturnAndOtherControlBytesAreWhiteSpace) {
  const std::string idn = session.send("*IDN?").value_or("");

  EXPECT_EQ(session.send("*IDN?\r"), idn);
  EXPECT_EQ(session.send("\v*IDN?\r;\t*IDN?\r"), idn + ";" + idn);
  EXPECT_EQ(session.next_error(), kNoErrorReply);
}

TEST_F(InstrumentTest, ParameterOnACommandThatTakesNoneQueuesParameterNotAllowed) {
  session.send("BOGUS");

  EXPECT_EQ(session.send("*CLS 1"), std::nullopt);
  EXPECT_EQ(session.send("SYST:ERR? ON"), std::nullopt);

  // *CLS did not run: the first error is still queued.
  EXPECT_EQ(session.next_error(), kUndefinedHeaderReply);
  EXPECT_EQ(session.next_error(), kParameterNotAllowedReply);
  EXPECT_EQ(session.next_error(), kParameterNotAllowedReply);
  EXPECT_EQ(session.next_error(), kNoErrorReply);
}

TEST_F(InstrumentTest, SyntaxErrorAnywhereOnALineRunsNothingOnIt) {
  session.send("BOGUS");

  EXPECT_EQ(session.send("*CLS;*IDN?;SYST:ERR? 1,"), std::nullopt);

  EXPECT_EQ(session.next_error(), kUndefinedHeaderReply);
  EXPECT_EQ(session.next_error(), kSyntaxErrorReply);
  EXPECT_EQ(session.next_error(), kNoErrorReply);
}

TEST_F(InstrumentTest, LineOfExactlyTheMaximumLengthRuns) {
  session.send("BOGUS");
  EXPECT_EQ(session.send(test::padded("*CLS", Instrument::kMaxLineLength)), std::nullopt);

  EXPECT_EQ(session.next_error(), kNoErrorReply);
}

TEST_F(InstrumentTest, LineOverTheMaximumLengthQueuesInputBufferOverrunAndRunsNothing) {
  session.send("BOGUS");
  EXPECT_EQ(session.send(test::padded("*CLS;*IDN?", Instrument::kMaxLineLength + 1)), std::nullopt);

  EXPECT_EQ(session.next_error(), kUndefinedHeaderReply);
  EXPECT_EQ(session.next_error(), kInputBufferOverrunReply);
  EXPECT_EQ(session.next_error(), kNoErrorReply);
}

TEST_F(InstrumentTest, FullErrorQueueKeepsTheOldestErrorsAndEndsWithQueueOverflow) {
  session.send("*CLS 1");  // -108 first, so the test can see which end of the queue survives.
  for (std::size_t i = 1; i < Session::kErrorQueueCapacity + 5; ++i) {
    session.send("BOGUS");
  }

  EXPECT_EQ(session.next_error(), kParameterNotAllowedReply);
  for (std::size_t i = 2; i < Session::kErrorQueueCapacity; ++i) {
    EXPECT_EQ(session.next_error(), kUndefinedHeaderReply) << "entry " << i;
  }
  EXPECT_EQ(session.next_error(), kQueueOverflowReply);
  EXPECT_EQ(session.next_error(), kNoErrorReply);
}

TEST_F(InstrumentTest, ErrorQueueHoldsItsCapacityWithoutOverflow) {
  for (std::size_t i = 0; i < Session::kErrorQueueCapacity; ++i) {
    session.send("BOGUS");
  }

  for (std::size_t i = 0; i < Session::kErrorQueueCapacity; ++i) {
    EXPECT_EQ(session.next_error(), kUndefinedHeaderReply) << "entry " << i;
  }
  EXPECT_EQ(session.next_error(), kNoErrorReply);
}

TEST_F(InstrumentTest, ErrorsAfterAnOverflowQueueBehindIt) {
  for (std::size_t i = 0; i < Session::kErrorQueueCapacity + 1; ++i) {
    session.send("BOGUS");
  }
  session.next_error();  // Frees one slot.

  session.send("*CLS 1");

  for (std::size_t i = 2; i < Session::kErrorQueueCapacity; ++i) {
    session.next_error();
  }
  EXPECT_EQ(session.next_error(), kQueueOverflowReply);
  EXPECT_EQ(session.next_error(), kParameterNotAllowedReply);
  EXPECT_EQ(session.next_error(), kNoErrorReply);
}

TEST_F(InstrumentTest, ExecuteRejectsASessionItDidNotOpen) {
  EXPECT_THROW(instrument.execute(SessionId{42}, "*IDN?", [](const auto&) {}), std::out_of_range);
}

TEST_F(InstrumentTest, ClosedSessionCanNoLongerExecute) {
  ScpiSession closed{instrument};

  closed.close();

  EXPECT_THROW(closed.start("*IDN?"), std::out_of_range);
  EXPECT_THROW(closed.close(), std::out_of_range);
  EXPECT_EQ(session.next_error(), kNoErrorReply);  // Other Sessions carry on.
}

// A closed Session's id never comes round again: 2^32 connect/disconnect cycles must not wrap.
static_assert(sizeof(SessionId) == sizeof(std::uint64_t));

TEST_F(InstrumentTest, CloseRejectsASessionItDidNotOpen) {
  EXPECT_THROW(instrument.close_session(SessionId{42}), std::out_of_range);
}

}  // namespace
}  // namespace openscope
