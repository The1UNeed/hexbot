cask "hexbot-client" do
  arch arm: "arm64", intel: "x64"
  version "0.1.5"
  sha256 arm: "66cd3a16e3ec7845bb41eb7df7867c2a16be7e3c23129ad700ce5da7e7c49b0c", intel: "207210bc6f3a246d603635257fa75109d033e6b0a8fc2a45d4b9f268e4ca5507"

  url "https://updates.hexbot.app/client/mac/#{arch}/HexbotClient-#{version}-mac-#{arch}.dmg"
  name "Hexbot Client"
  desc "Client-only Hexbot desktop app that connects to a Hexbot daemon elsewhere"
  homepage "https://hexbot.app"

  conflicts_with cask: "hexbot"

  app "Hexbot Client [alpha].app"

  zap trash: "~/.hexbot/desktop-data"
end
