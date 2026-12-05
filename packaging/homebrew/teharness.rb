# Homebrew formula for ToolsEnabled/homebrew-tap (brew install toolsenabled/tap/teharness).
# Uses the pinned standalone archives (with bundled OpenJS-notarized Node 24.22.1) so Fleet V6
# works out of the box regardless of any system Node version installed on macOS or Linux.
class Teharness < Formula
  desc "Source-available multi-lead terminal agent harness with Fleet V6, TEVault, and Connect"
  homepage "https://toolsenabled.ai"
  version "0.2.3"
  license "FSL-1.1-MIT"

  on_macos do
    on_arm do
      url "https://toolsenabled.ai/download/teharness/0.2.3/TEHarness-0.2.3-macos-arm64.tar.gz"
      sha256 "d649148630ea2be341f0c1a5d540506c9afbb58219ca30c963b879c61996a257"
    end
    on_intel do
      url "https://toolsenabled.ai/download/teharness/0.2.3/TEHarness-0.2.3-macos-x64.tar.gz"
      sha256 "0852085fa703fcd35302ea96dd78cc0a0c3f5bebfe9afcb177003e700631069a"
    end
  end

  on_linux do
    on_intel do
      url "https://toolsenabled.ai/download/teharness/0.2.3/TEHarness-0.2.3-linux-x64.tar.gz"
      sha256 "34d58c74958811a9ec66ca65651f5b66bbfc0e53b0021a49beed5e144b4815a9"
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
