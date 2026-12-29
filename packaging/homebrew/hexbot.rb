cask "hexbot" do
  arch arm: "arm64", intel: "x64"
  version "0.1.5"
  sha256 arm: "8cb7bf74e117ead464e11258504be8f143dd0bb214c08caa455d31d397496467", intel: "c9f7b5fe4dde4d4cd8492b8c6b8bd36820643c4ea50642041d4bf957dffda2af"

  url "https://updates.hexbot.app/full/mac/#{arch}/Hexbot-#{version}-mac-#{arch}.dmg"
  name "Hexbot"
  desc "Self-hosted multi-agent desktop app"
  homepage "https://hexbot.app"

  app "Hexbot [alpha].app"

  zap trash: "~/.hexbot"
end
