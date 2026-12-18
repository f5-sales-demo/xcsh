def required_jobs:
  if any(.jobs[]; .name == "TypeScript tests (native-dependent)") then
    ["check", "TypeScript tests (native-independent)", "TypeScript tests (native-dependent)", "Test installation methods"]
  else
    ["check", "test", "Test installation methods"]
  end;

def common_native_jobs:
  [
    "Native build (linux, x64, baseline)",
    "Native build (linux, x64, modern)",
    "Native build (ubuntu-24.04, arm64)",
    "Native build (macos-14, arm64)",
    "Native build (windows-latest, x64)",
    "Native build (windows-latest, x64)"
  ];

# Preserve validation of archived runs while accepting the current runner names.
def native_job_name:
  if . == "Native build (macos-latest, arm64)" or . == "Native build (macos-15, arm64)" or . == "Native build (macos-26, arm64)" or . == "Native build (xcode-27, arm64)" then
    "Native build (macos-14, arm64)"
  else
    .
  end;

required_jobs as $required |
([.jobs[] | select(.name | startswith("Native build (")) | .name | split(" / ")[0] | native_job_name] | sort) as $native |
([.jobs[] | select(.name as $name | $required | index($name)) | .name] | sort) ==
  ($required | sort) and
any(
  ["Native build (xcsh-imac-x64, x64, baseline + modern)"],
  ["Native build (macos-26-intel, x64)", "Native build (macos-26-intel, x64)"],
  ["Native build (macos-15-intel, x64)", "Native build (macos-15-intel, x64)"];
  ((common_native_jobs + .) | sort) == $native
) and
all(
  .jobs[]
  | select(
      (.name as $name | $required | index($name)) or
      (.name | startswith("Native build ("))
    );
  .conclusion == "success"
)
