"""Waveform transfer against the real engine: binary blocks decoded with `WAV:PRE?`, the ASCII
form, and PyVISA's own block reader (docs/scpi-reference.md, Waveform transfer)."""

import array
import re
from pathlib import Path
from typing import Any

import pytest
import pyvisa
from engine_helpers import LONGEST_RECORD, RECORD_LENGTH, SOCKET_ONLY, read_channel, take_capture

from openscope_client import NO_ERROR, Function, Preamble, WaveformFormat
from openscope_client.errors import parse_error_entry

#: The time-zero sample for the `*RST` 50% trigger position: round(0.5 x 9999), half away from
#: zero.
TIME_ZERO = 5000

SCPI_REFERENCE = Path(__file__).parents[3] / "docs" / "scpi-reference.md"


def take_square_wave(scope):
    """Takes one capture of Generator 1's 1 kHz square wave (1000 samples per cycle at the
    `*RST` 1 MS/s), triggered on its rising edge at 0 V."""
    scope.generator(1).function = Function.SQUARE
    take_capture(scope)


def test_read_decodes_the_block_and_places_it_with_the_preamble(scope):
    take_square_wave(scope)

    waveform = scope.waveform.read()

    assert waveform.preamble == Preamble(1e6, RECORD_LENGTH, 1.0, 0.0, TIME_ZERO, False)
    assert len(waveform.samples) == RECORD_LENGTH
    assert set(waveform.samples) == {-1.0, 1.0}  # 2 Vpp, exact in float32.
    # The rising edge is the trigger event at time zero; a cycle is 1000 samples, high for the
    # first half (give or take the sample the phase rounds into at the half-cycle).
    assert waveform.samples[TIME_ZERO - 1 : TIME_ZERO + 1] == (-1.0, 1.0)
    assert waveform.samples[TIME_ZERO : TIME_ZERO + 499] == (1.0,) * 499
    assert waveform.samples[TIME_ZERO + 501 : TIME_ZERO + 999] == (-1.0,) * 498
    times = waveform.times()
    assert (times[0], times[TIME_ZERO], times[-1]) == (-0.005, 0.0, 0.004999)


def test_a_dc_level_reads_back_exactly(scope):
    scope.generator(1).function = Function.DC
    scope.generator(1).offset = 0.375
    take_capture(scope)

    waveform = scope.waveform.read()

    assert waveform.samples == (0.375,) * RECORD_LENGTH
    assert waveform.preamble.untriggered  # A flat signal never triggers: Auto took it.


def test_the_ascii_form_holds_the_same_samples(scope):
    scope.generator(1).noise = 0.1  # Values that float32 rounds.
    take_capture(scope)
    real = scope.waveform.read().samples

    scope.waveform.format = WaveformFormat.ASCII
    text = scope.query("WAV:DATA?").split(",")

    assert tuple(array.array("f", map(float, text))) == real  # Each value read as a float32.


def test_pyvisa_query_binary_values_reads_the_block_with_its_defaults(engine, scope):
    scope.generator(1).noise = 0.1
    take_capture(scope)
    expected = scope.waveform.read().samples

    # The manager stays open: pyvisa may share it with the client's own resource.
    manager = pyvisa.ResourceManager("@py")
    resource_name = f"TCPIP0::127.0.0.1::{engine.port}::SOCKET"
    with manager.open_resource(
        resource_name, read_termination="\n", write_termination="\n"
    ) as resource:
        resource.write("WAV:FORM REAL")
        values = resource.query_binary_values("WAV:DATA?")
        assert parse_error_entry(resource.query("SYST:ERR?").encode()) == NO_ERROR

    assert tuple(values) == expected


@SOCKET_ONLY  # The client only checks what the example read.
def test_the_pyvisa_example_in_the_scpi_reference_reads_the_longest_record(engine, scope):
    """Runs the example as it is written, but for the port and a last line that reads the error
    queue of the example's own Session."""
    section = re.search(r"^### PyVISA\n(.*?)^##", SCPI_REFERENCE.read_text("utf-8"), re.M | re.S)
    assert section, f"no PyVISA section in {SCPI_REFERENCE}"
    examples = re.findall(r"```python\n(.*?)```", section[1], re.S)
    assert len(examples) == 1, f"{len(examples)} python examples in the PyVISA section, not 1"
    example = examples[0]
    assert example.count("::5025::") == 1, "the PyVISA example must name port 5025 once"
    example = example.replace("::5025::", f"::{engine.port}::")
    example += '    error = scope.query("SYST:ERR?")\n'  # Inside its `with` block.
    scope.generator(1).noise = 0.1  # Every byte value turns up in the block, `\n` included.
    scope.timeout = 30

    names: dict[str, Any] = {}
    exec(example, names)

    assert len(names["volts"]) == LONGEST_RECORD
    assert tuple(names["volts"]) == scope.waveform.read().samples
    assert parse_error_entry(names["error"].encode()) == NO_ERROR


def test_a_large_record_transfers_whole(scope):
    scope.acquisition.record_length = LONGEST_RECORD  # A 4 MB block.
    scope.generator(1).noise = 0.1
    scope.timeout = 30
    take_capture(scope)

    waveform = scope.waveform.read()

    assert waveform.preamble.record_length == len(waveform.samples) == LONGEST_RECORD
    assert len(set(waveform.samples)) > 1000


@pytest.mark.parametrize("channel", [2, 4])
def test_each_channel_reads_its_own_generator(scope, channel):
    scope.channel(channel).enabled = True
    scope.generator(channel).function = Function.DC
    scope.generator(channel).offset = -0.5 * channel
    take_capture(scope)

    waveform = read_channel(scope, channel)

    assert waveform.samples == (-0.5 * channel,) * RECORD_LENGTH
