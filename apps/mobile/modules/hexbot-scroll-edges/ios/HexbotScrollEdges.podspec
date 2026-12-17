Pod::Spec.new do |s|
  s.name = 'HexbotScrollEdges'
  s.version = '1.0.0'
  s.summary = 'Connect Hexbot’s floating controls to UIKit scroll edges.'
  s.homepage = 'https://hexbot.app'
  s.license = 'Apache-2.0'
  s.author = 'Hexbot contributors'
  s.source = { :path => '.' }
  s.platform = :ios, '16.4'
  s.swift_version = '5.9'
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files = '*.swift'
end
