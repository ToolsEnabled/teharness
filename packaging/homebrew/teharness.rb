# Homebrew formula for ToolsEnabled/homebrew-tap (brew install toolsenabled/tap/teharness).
# Uses the pinned standalone archives (with bundled OpenJS-notarized Node 24.22.1) so Fleet V6
# works out of the box regardless of any system Node version installed on macOS or Linux.
class Teharness < Formula
  desc "Source-available multi-lead terminal agent harness with Fleet V6, TEVault, and Connect"
  homepage "https://toolsenabled.ai"
  version "0.2.4"
  license "FSL-1.1-MIT"

  on_macos do
    on_arm do
      url "https://toolsenabled.ai/download/teharness/0.2.4/TEHarness-0.2.4-macos-arm64.tar.gz"
      sha256 "b5b559526906e7d59ee1d9b7926b5d4280c0ed72bc27e6e3fe8af3e1e5e9a8de"
    end
    on_intel do
      url "https://toolsenabled.ai/download/teharness/0.2.4/TEHarness-0.2.4-macos-x64.tar.gz"
      sha256 "e673fa024c92e8fd82cd5080b8998656a4bb8903e69c53ce14926ddafddc9028"
    end
  end

  on_linux do
    on_intel do
      url "https://toolsenabled.ai/download/teharness/0.2.4/TEHarness-0.2.4-linux-x64.tar.gz"
      sha256 "618247968618e35d572da25fac17ebcb8489e79205d4314573ae62218be72034"
    end
  end

  def install
    libexec.install Dir["*"]
    bin.install_symlink libexec/"bin/teharness"
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/teharness --version")
  end
end
