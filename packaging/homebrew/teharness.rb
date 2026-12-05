# Homebrew formula for ToolsEnabled/homebrew-tap (brew install toolsenabled/tap/teharness).
# Uses the pinned standalone archives (with bundled OpenJS-notarized Node 24.22.1) so Fleet V6
# works out of the box regardless of any system Node version installed on macOS or Linux.
class Teharness < Formula
  desc "Source-available multi-lead terminal agent harness with Fleet V6, TEVault, and Connect"
  homepage "https://toolsenabled.ai"
  version "0.2.0"
  license "FSL-1.1-MIT"

  on_macos do
    on_arm do
      url "https://toolsenabled.ai/download/teharness/0.2.0/TEHarness-0.2.0-macos-arm64.tar.gz"
      sha256 "495d37660ed72106aed3e8eebc311a2a9bcb172c76c3e59a5252d412b412ecc1"
    end
    on_intel do
      url "https://toolsenabled.ai/download/teharness/0.2.0/TEHarness-0.2.0-macos-x64.tar.gz"
      sha256 "d524a78d860f27490545d392eddb25a2108edc813da2dfeef85d8f0a7fdca5cd"
    end
  end

  on_linux do
    on_intel do
      url "https://toolsenabled.ai/download/teharness/0.2.0/TEHarness-0.2.0-linux-x64.tar.gz"
      sha256 "b06c89f732091c9f47b902ab828a02b089e5610da6259ca6d9462854688fbcfb"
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
