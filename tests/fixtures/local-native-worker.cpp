#include <fcntl.h>
#include <cstdlib>
#include <unistd.h>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <regex>
#include <set>
#include <sstream>
#include <stdexcept>
#include <string>
#include <vector>

namespace fs = std::filesystem;
std::string read(const std::string& file) {
  std::ifstream stream(file);
  if (!stream) throw std::runtime_error("cannot read fixture input: " + file);
  return std::string(std::istreambuf_iterator<char>(stream), {});
}
std::string env(const char* key) {
  const char* value = std::getenv(key);
  if (!value) throw std::runtime_error(std::string("missing fixture input: ") + key);
  return value;
}
std::string quote(const std::string& text) {
  std::string out = "\"";
  for (unsigned char c : text) {
    switch (c) {
      case '\\': out += "\\\\"; break;
      case '"': out += "\\\""; break;
      case '\n': out += "\\n"; break;
      case '\r': out += "\\r"; break;
      case '\t': out += "\\t"; break;
      default: if (c < 32) throw std::runtime_error("unexpected control character"); out += c;
    }
  }
  return out + "\"";
}
std::string decode(const std::string& text) {
  std::string out;
  for (size_t i = 0; i < text.size(); ++i) {
    if (text[i] != '\\') { out += text[i]; continue; }
    if (++i == text.size()) throw std::runtime_error("truncated JSON string");
    switch (text[i]) {
      case '\\': case '"': case '/': out += text[i]; break;
      case 'n': out += '\n'; break; case 'r': out += '\r'; break; case 't': out += '\t'; break;
      default: throw std::runtime_error("unsupported fixture JSON escape");
    }
  }
  return out;
}
std::string field(const std::string& json, const std::string& key) {
  std::smatch match;
  const std::regex pattern("\"" + key + "\"\\s*:\\s*\"((?:\\\\.|[^\"\\\\])*)\"");
  if (!std::regex_search(json, match, pattern)) throw std::runtime_error("missing JSON field: " + key);
  return decode(match[1]);
}
std::string number(const std::string& json, const std::string& key) {
  std::smatch match;
  if (!std::regex_search(json, match, std::regex("\"" + key + "\"\\s*:\\s*([0-9]+)"))) throw std::runtime_error("missing numeric field");
  return match[1];
}
std::vector<std::string> objects(const std::string& json, const std::string& key = "") {
  const auto keyAt = key.empty() ? 0 : json.find("\"" + key + "\"");
  auto i = json.find('[', keyAt);
  if (i == std::string::npos) throw std::runtime_error("missing object array");
  std::vector<std::string> result;
  while (++i < json.size() && json[i] != ']') {
    if (json[i] != '{') continue;
    const auto start = i;
    int depth = 1; bool quoted = false;
    while (++i < json.size() && depth > 0) {
      if (quoted && json[i] == '\\') { ++i; continue; }
      if (json[i] == '"') { quoted = !quoted; continue; }
      if (!quoted && json[i] == '{') ++depth;
      if (!quoted && json[i] == '}') --depth;
      if (depth == 0) break;
    }
    if (depth != 0) throw std::runtime_error("incomplete object array");
    result.push_back(json.substr(start, i - start + 1));
  }
  return result;
}
std::vector<std::string> strings(const std::string& json, const std::string& key) {
  const auto start = json.find('[', json.find("\"" + key + "\""));
  const auto end = json.find(']', start);
  if (start == std::string::npos || end == std::string::npos) throw std::runtime_error("missing string array");
  const auto values = json.substr(start + 1, end - start - 1);
  const std::regex pattern("\"((?:\\\\.|[^\"\\\\])*)\"");
  std::vector<std::string> result;
  for (std::sregex_iterator it(values.begin(), values.end(), pattern), last; it != last; ++it) result.push_back(decode((*it)[1]));
  return result;
}
std::string array(const std::set<std::string>& values) {
  std::string result = "[";
  for (const auto& value : values) { if (result.size() > 1) result += ','; result += quote(value); }
  return result + ']';
}
void publish(const std::string& file, const std::string& bytes) {
  const auto temporary = file + ".tmp";
  int fd = open(temporary.c_str(), O_WRONLY | O_CREAT | O_EXCL, 0600);
  if (fd < 0) throw std::runtime_error("fixture publication failed");
  size_t offset = 0;
  while (offset < bytes.size()) {
    auto count = write(fd, bytes.data() + offset, bytes.size() - offset);
    if (count <= 0) { close(fd); throw std::runtime_error("fixture publication made no progress"); }
    offset += count;
  }
  if (fsync(fd) != 0 || close(fd) != 0 || rename(temporary.c_str(), file.c_str()) != 0) throw std::runtime_error("fixture publication failed");
  fd = open(fs::path(file).parent_path().c_str(), O_RDONLY);
  if (fd < 0 || fsync(fd) != 0 || close(fd) != 0) throw std::runtime_error("fixture directory sync failed");
}
int main(int argc, char** argv) {
  try {
    if (argc != 2) throw std::runtime_error("fixture mode required");
    const auto input = read(env("ZIGRIX_DISPATCH_CONTEXT_PATH"));
    const auto generation = number(input, "dispatchGeneration");
    if (std::string(argv[1]) == "instruction") {
      const auto root = env("ZIGRIX_INSTRUCTION_FIXTURE");
      publish(env("ZIGRIX_DISPATCH_ACK_PATH"), input);
      const auto multi = std::getenv("ZIGRIX_INSTRUCTION_MULTI");
      const auto name = (multi != nullptr && std::string(multi) == "1" ? field(input, "unitId") + '-' : std::string()) + generation;
      publish(root + '/' + name + ".json", input);
      if (read(root + '/' + name + ".fifo") != "release") throw std::runtime_error("invalid fixture release");
      return 0;
    }
    if (std::string(argv[1]) != "evidence") throw std::runtime_error("unknown fixture mode");
    const auto unitId = field(input, "unitId");
    std::string plan;
    for (const auto& entry : fs::directory_iterator(env("ZIGRIX_TASK_PLANS_DIR"))) {
      if (entry.path().extension() != ".json") continue;
      const auto candidate = read(entry.path());
      if (field(candidate, "goalId") == field(input, "goalId") && field(candidate, "taskId") == field(input, "taskId")
        && field(candidate, "executionPlanHash") == field(input, "executionPlanHash")
        && number(candidate, "executionPlanVersion") == number(input, "executionPlanVersion")) {
        if (!plan.empty()) throw std::runtime_error("ambiguous canonical task plan");
        plan = candidate;
      }
    }
    if (plan.empty()) throw std::runtime_error("the exact dispatch-bound task plan is missing");
    const auto planUnits = objects(plan, "executionUnits");
    std::string unit;
    for (const auto& candidate : planUnits) if (field(candidate, "id") == unitId) unit = candidate;
    if (unit.empty()) throw std::runtime_error("unit is not in the real task plan");
    const bool qa = field(unit, "kind") == "verification";
    bool passed = true, cwdFound = false;
    const auto repositoryInputs = std::getenv("ZIGRIX_REPOSITORIES");
    const auto worktrees = objects(repositoryInputs == nullptr ? env("ZIGRIX_WORKTREES") : repositoryInputs);
    const auto dirtyFlow = std::getenv("ZIGRIX_DIRTY_QA_FIXTURE");
    for (const auto& worktree : worktrees) {
      const auto directory = field(worktree, "path");
      cwdFound = cwdFound || fs::canonical(directory) == fs::canonical(fs::current_path());
      if (dirtyFlow != nullptr && std::string(dirtyFlow) == "1") {
        if (!qa) {
          passed = passed && read(directory + "/tracked.txt") == "canonical\n";
          publish(directory + "/tracked.txt", "worker change\n");
          publish(directory + "/worker-output.txt", "owned untracked work\n");
        }
        passed = passed && read(directory + "/tracked.txt") == "worker change\n"
          && read(directory + "/worker-output.txt") == "owned untracked work\n";
      } else passed = passed && read(directory + "/tracked.txt") == "canonical\n";
    }
    passed = passed && cwdFound && !worktrees.empty();
    const auto covered = qa ? planUnits : std::vector<std::string>{unit};
    std::set<std::string> dods, tests;
    std::string mappings = "[";
    for (const auto& item : covered) {
      const auto dod = field(item, "dod"); dods.insert(dod);
      for (const auto& test : strings(item, "requiredTests")) {
        tests.insert(test);
        if (mappings.size() > 1) mappings += ',';
        mappings += "{\"dod\":" + quote(dod) + ",\"test\":" + quote(test) + '}';
      }
    }
    mappings += ']';
    const auto status = quote(passed ? "passed" : "failed");
    std::string results = "[";
    for (const auto& test : tests) { if (results.size() > 1) results += ','; results += "{\"test\":" + quote(test) + ",\"status\":" + status + '}'; }
    results += ']';
    std::cout << "{\"schemaVersion\":1,\"kind\":\"completion_evidence\",\"evidenceId\":" << quote(field(input, "dispatchId") + ':' + unitId);
    for (const auto& key : {"goalId", "taskId", "unitId", "dispatchId"}) std::cout << ',' << quote(key) << ':' << quote(field(input, key));
    std::cout << ",\"dispatchGeneration\":" << generation << ",\"agentId\":" << quote(field(unit, "owner"))
      << ",\"role\":" << quote(qa ? "qa" : "worker") << ",\"outcome\":" << status << ",\"dodItems\":" << array(dods)
      << ",\"requiredTests\":" << array(tests) << ",\"testResults\":" << results << ",\"mappings\":" << mappings << "}\n";
    return passed ? 0 : 1;
  } catch (const std::exception& error) { std::cerr << error.what() << '\n'; return 2; }
}
