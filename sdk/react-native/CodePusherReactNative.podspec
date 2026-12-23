require "json"

package = JSON.parse(File.read(File.join(__dir__, "package.json")))

Pod::Spec.new do |s|
  s.name         = "CodePusherReactNative"
  s.version      = package["version"]
  s.summary      = package["description"]
  s.homepage     = "https://github.com/rahmanazhar/codepusher"
  s.license      = package["license"]
  s.authors      = "codepusher contributors"
  s.platforms    = { :ios => "13.4" }
  s.source       = { :git => "https://github.com/rahmanazhar/codepusher.git", :tag => "v#{s.version}" }
  s.swift_version = "5.9"

  # The core SDK sits next to this package in the codepusher repository.
  s.source_files = "ios/*.{h,m,swift}", "../ios/Sources/CodePusher/*.swift"

  s.dependency "React-Core"
  s.dependency "ZIPFoundation", "~> 0.9.19"
end
