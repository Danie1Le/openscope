find_package(Threads REQUIRED)
find_package(boost_asio CONFIG REQUIRED)
find_package(boost_beast CONFIG REQUIRED)
find_package(nlohmann_json CONFIG REQUIRED)

add_library(openscope
  openscope/block_assembler.cpp
  openscope/capture.cpp
  openscope/capture_assembler.cpp
  openscope/fault.cpp
  openscope/fft.cpp
  openscope/generator.cpp
  openscope/instrument.cpp
  openscope/instrument_commands.cpp
  openscope/live_pipeline.cpp
  openscope/measurement.cpp
  openscope/measurement_statistics.cpp
  openscope/measuring_queue.cpp
  openscope/pacer.cpp
  openscope/sample_block.cpp
  openscope/spectrum_cache.cpp
  openscope/scpi/command_tree.cpp
  openscope/scpi/parser.cpp
  openscope/scpi/response.cpp
  openscope/trigger.cpp)
target_include_directories(openscope PUBLIC ${CMAKE_CURRENT_SOURCE_DIR})
target_link_libraries(openscope PUBLIC Threads::Threads PRIVATE openscope_warnings)
target_compile_definitions(openscope PRIVATE OPENSCOPE_VERSION="${PROJECT_VERSION}")

# The SCPI server over TCP (#13) and WebSocket (#90), apart from the instrument so only transports
# need Boost.Asio and Boost.Beast.
add_library(openscope_server
  openscope/server/connection.cpp
  openscope/server/idle_timer.cpp
  openscope/server/json_log.cpp
  openscope/server/scpi_server.cpp
  openscope/server/session_link.cpp
  openscope/server/tcp_connection.cpp
  openscope/server/websocket_connection.cpp)
target_link_libraries(openscope_server PUBLIC openscope Boost::asio Boost::beast
  nlohmann_json::nlohmann_json PRIVATE openscope_warnings)

# The runnable engine: the live instrument behind the SCPI server. Option parsing is a library so
# the tests can reach it; it reads addresses as the server does, with Boost.Asio.
add_library(openscope_engine engine/engine_options.cpp)
target_link_libraries(openscope_engine PUBLIC openscope PRIVATE Boost::asio openscope_warnings)
add_executable(openscope_engine_main engine/main.cpp)
set_target_properties(openscope_engine_main PROPERTIES OUTPUT_NAME openscope-engine)
target_link_libraries(openscope_engine_main PRIVATE openscope_engine openscope_server
  openscope_warnings)
