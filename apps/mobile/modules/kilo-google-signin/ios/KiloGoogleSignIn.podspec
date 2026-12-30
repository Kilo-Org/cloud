Pod::Spec.new do |s|
  s.name = 'KiloGoogleSignIn'
  s.version = '1.0.0'
  s.summary = 'Native Google Sign-In with OpenID Connect nonce support'
  s.description = 'Local Expo module bridging GoogleSignIn-iOS with explicit OIDC nonce injection.'
  s.license = { :type => 'Proprietary' }
  s.author = 'Kilo'
  s.homepage = 'https://github.com/Kilo-Org/cloud'
  s.source = { :git => 'https://github.com/Kilo-Org/cloud.git' }
  s.platforms = { :ios => '16.4' }
  s.swift_version = '5.9'
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.dependency 'GoogleSignIn', '~> 10.1.0'
  s.source_files = '**/*.swift'
  s.pod_target_xcconfig = { 'DEFINES_MODULE' => 'YES' }
end
