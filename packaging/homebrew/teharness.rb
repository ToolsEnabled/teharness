# Homebrew formula for ToolsEnabled/homebrew-tap (brew install toolsenabled/tap/teharness).
# Uses the pinned standalone archives (with bundled OpenJS-notarized Node 24.22.1) so Fleet V6
# works out of the box regardless of any system Node version installed on macOS or Linux.
class Teharness < Formula
  desc "Source-available multi-lead terminal agent harness with Fleet V6, TEVault, and Connect"
  homepage "https://toolsenabled.ai"
  version "0.3.1"
  license "FSL-1.1-MIT"

  on_macos do
    on_arm do
      url "https://toolsenabled.ai/download/teharness/0.3.1/TEHarness-0.3.1-macos-arm64.tar.gz"
      sha256 "6ded1d118684047fe20af47237b2f9bc5e954ef3aa9c9ae69123c3d87aaa4efa"
    end
    on_intel do
      url "https://toolsenabled.ai/download/teharness/0.3.1/TEHarness-0.3.1-macos-x64.tar.gz"
      sha256 "b5567868b38067f1a7e3ecf8b0769ea4ad734abb16e9968982fb6fc560e9502f"
    end
  end

  on_linux do
    on_intel do
      url "https://toolsenabled.ai/download/teharness/0.3.1/TEHarness-0.3.1-linux-x64.tar.gz"
      sha256 "165715a3bc91a1f776ec63aa825a871d709e0a90170621d567887987ec9eab09"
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
