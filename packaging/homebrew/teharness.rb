# Homebrew formula for ToolsEnabled/homebrew-tap (brew install toolsenabled/tap/teharness).
# Uses the pinned standalone archives (with bundled OpenJS-notarized Node 24.22.1) so Fleet V6
# works out of the box regardless of any system Node version installed on macOS or Linux.
class Teharness < Formula
  desc "Source-available multi-lead terminal agent harness with Fleet V6, TEVault, and Connect"
  homepage "https://toolsenabled.ai"
  version "0.2.1"
  license "FSL-1.1-MIT"

  on_macos do
    on_arm do
      url "https://toolsenabled.ai/download/teharness/0.2.1/TEHarness-0.2.1-macos-arm64.tar.gz"
      sha256 "ee11557e20b979cedec5dc72dcd98ee5cc4f79b75bec80eb4c95de7a7dbe15f0"
    end
    on_intel do
      url "https://toolsenabled.ai/download/teharness/0.2.1/TEHarness-0.2.1-macos-x64.tar.gz"
      sha256 "b8afd8b8ef2b37aaf90b09c15c3496500045886f6360cd3ec0b5874cb32ca353"
    end
  end

  on_linux do
    on_intel do
      url "https://toolsenabled.ai/download/teharness/0.2.1/TEHarness-0.2.1-linux-x64.tar.gz"
      sha256 "a6c40d6d7a8792776c6ce211c48519af276a47e2f8bb4d99e024402b73208f47"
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
