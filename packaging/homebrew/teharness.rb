# Homebrew formula for ToolsEnabled/homebrew-tap (brew install toolsenabled/tap/teharness).
# Uses the pinned standalone archives (with bundled OpenJS-notarized Node 24.22.1) so Fleet V6
# works out of the box regardless of any system Node version installed on macOS or Linux.
class Teharness < Formula
  desc "Source-available multi-lead terminal agent harness with Fleet V6, TEVault, and Connect"
  homepage "https://toolsenabled.ai"
  version "0.3.0"
  license "FSL-1.1-MIT"

  on_macos do
    on_arm do
      url "https://toolsenabled.ai/download/teharness/0.3.0/TEHarness-0.3.0-macos-arm64.tar.gz"
      sha256 "05d1b177ea934c0732032891f98baa1206f82c310e14c9788b45b829caeed921"
    end
    on_intel do
      url "https://toolsenabled.ai/download/teharness/0.3.0/TEHarness-0.3.0-macos-x64.tar.gz"
      sha256 "76e36045b55afe904bbcbec7414259e64e6e0f1d7ed78408953058ea493f4210"
    end
  end

  on_linux do
    on_intel do
      url "https://toolsenabled.ai/download/teharness/0.3.0/TEHarness-0.3.0-linux-x64.tar.gz"
      sha256 "1bb6062643089885b64001e33f996887fe366e298267da5553099516d4864052"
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
