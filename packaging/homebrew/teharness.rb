# Homebrew formula for ToolsEnabled/homebrew-tap (brew install toolsenabled/tap/teharness).
# Uses the pinned standalone archives (with bundled OpenJS-notarized Node 24.22.1) so Fleet V6
# works out of the box regardless of any system Node version installed on macOS or Linux.
class Teharness < Formula
  desc "Source-available multi-lead terminal agent harness with Fleet V6, TEVault, and Connect"
  homepage "https://toolsenabled.ai"
  version "0.1.0"
  license "FSL-1.1-MIT"

  on_macos do
    on_arm do
      url "https://toolsenabled.ai/download/teharness/0.1.0/TEHarness-0.1.0-macos-arm64.tar.gz"
      sha256 "e3f9f97b37fc101949d32a8c5803bd4b8e9d0b8e5eff512a7dd52285bd9823eb"
    end
    on_intel do
      url "https://toolsenabled.ai/download/teharness/0.1.0/TEHarness-0.1.0-macos-x64.tar.gz"
      sha256 "f52f7327a0876f254d098efaf345a10db017e40fea597efcc102672fd624b64b"
    end
  end

  on_linux do
    on_intel do
      url "https://toolsenabled.ai/download/teharness/0.1.0/TEHarness-0.1.0-linux-x64.tar.gz"
      sha256 "f219dc296d87400a4ade534db812ed3084137ee428d68977ad0ba03bb34df2a5"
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
