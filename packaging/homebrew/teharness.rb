# Homebrew formula for ToolsEnabled/homebrew-tap (brew install toolsenabled/tap/teharness).
# Uses the pinned standalone archives (with bundled OpenJS-notarized Node 24.22.1) so Fleet V6
# works out of the box regardless of any system Node version installed on macOS or Linux.
class Teharness < Formula
  desc "Source-available multi-lead terminal agent harness with Fleet V6, TEVault, and Connect"
  homepage "https://toolsenabled.ai"
  version "0.2.2"
  license "FSL-1.1-MIT"

  on_macos do
    on_arm do
      url "https://toolsenabled.ai/download/teharness/0.2.2/TEHarness-0.2.2-macos-arm64.tar.gz"
      sha256 "5d6d3b0c79546765743dae0e32e9a96f32b929ffa299fa36269ac6d56d555133"
    end
    on_intel do
      url "https://toolsenabled.ai/download/teharness/0.2.2/TEHarness-0.2.2-macos-x64.tar.gz"
      sha256 "410dbedc9afab828a3585d2dfb4c8621b4310da42001ad872ac784be7c74c26f"
    end
  end

  on_linux do
    on_intel do
      url "https://toolsenabled.ai/download/teharness/0.2.2/TEHarness-0.2.2-linux-x64.tar.gz"
      sha256 "51df2cf0eba7354c352cc6e53e284b549a543c9d69bd02069bd9da5f528c1aa7"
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
