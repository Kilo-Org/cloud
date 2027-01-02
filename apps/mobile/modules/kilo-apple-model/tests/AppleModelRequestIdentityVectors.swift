// generated from request-identity-contract.json; do not edit by hand.

enum AppleModelRequestIdentityVectors {
  static let all: [(name: String, system: String, tools: [AppleModelAccountingTool], messages: [AppleModelAccountingMessage], digest: String)] = [
    (
      name: "empty",
      system: "",
      tools: [],
      messages: [],
      digest: "4ab0f7b72003b343"
    ),
    (
      name: "canonical",
      system: "Be brief.",
      tools: [AppleModelAccountingTool(name: "time", description: "Current time", parameters: "{}")],
      messages: [AppleModelAccountingMessage(role: "user", text: "Hi", images: [], calls: [], callId: "", name: ""), AppleModelAccountingMessage(role: "toolCalls", text: "", images: [], calls: [AppleModelAccountingCall(id: "c1", name: "time", arguments: "{}")], callId: "", name: ""), AppleModelAccountingMessage(role: "toolOutput", text: "noon", images: [], calls: [], callId: "c1", name: "time")],
      digest: "a2e4cec8fa2ef9a0"
    ),
    (
      name: "tools-images-calls",
      system: "Be brief.",
      tools: [AppleModelAccountingTool(name: "time", description: "Current time", parameters: "{}"), AppleModelAccountingTool(name: "lookup", description: "Look something up", parameters: "{\"type\":\"object\"}")],
      messages: [AppleModelAccountingMessage(role: "user", text: "Hi", images: [AppleModelAccountingImage(media: "image/png", data: "aGVsbG8=")], calls: [], callId: "", name: ""), AppleModelAccountingMessage(role: "toolCalls", text: "", images: [], calls: [AppleModelAccountingCall(id: "c1", name: "time", arguments: "{}"), AppleModelAccountingCall(id: "c2", name: "lookup", arguments: "{\"query\":\"x\"}")], callId: "", name: ""), AppleModelAccountingMessage(role: "toolOutput", text: "noon", images: [], calls: [], callId: "c1", name: "time"), AppleModelAccountingMessage(role: "assistant", text: "It is noon.", images: [AppleModelAccountingImage(media: "image/jpeg", data: "d29ybGQ=")], calls: [], callId: "", name: "")],
      digest: "3287aeb756164f8d"
    ),
    (
      name: "non-bmp-unicode",
      system: "Be brief. 🙂",
      tools: [],
      messages: [AppleModelAccountingMessage(role: "user", text: "Hello 👋🌍", images: [], calls: [], callId: "", name: ""), AppleModelAccountingMessage(role: "assistant", text: "Hi 🚀", images: [], calls: [], callId: "", name: "")],
      digest: "d810bce25f9acdf8"
    ),
    (
      name: "reordered-messages",
      system: "Be brief.",
      tools: [AppleModelAccountingTool(name: "time", description: "Current time", parameters: "{}")],
      messages: [AppleModelAccountingMessage(role: "toolCalls", text: "", images: [], calls: [AppleModelAccountingCall(id: "c1", name: "time", arguments: "{}")], callId: "", name: ""), AppleModelAccountingMessage(role: "user", text: "Hi", images: [], calls: [], callId: "", name: ""), AppleModelAccountingMessage(role: "toolOutput", text: "noon", images: [], calls: [], callId: "c1", name: "time")],
      digest: "e8a627e83b901d8c"
    ),
    (
      name: "mutated-system",
      system: "Be brief!",
      tools: [AppleModelAccountingTool(name: "time", description: "Current time", parameters: "{}")],
      messages: [AppleModelAccountingMessage(role: "user", text: "Hi", images: [], calls: [], callId: "", name: ""), AppleModelAccountingMessage(role: "toolCalls", text: "", images: [], calls: [AppleModelAccountingCall(id: "c1", name: "time", arguments: "{}")], callId: "", name: ""), AppleModelAccountingMessage(role: "toolOutput", text: "noon", images: [], calls: [], callId: "c1", name: "time")],
      digest: "dd60edbb52b61b99"
    ),
    (
      name: "mutated-tool-parameters",
      system: "Be brief.",
      tools: [AppleModelAccountingTool(name: "time", description: "Current time", parameters: "{\"x\":1}")],
      messages: [AppleModelAccountingMessage(role: "user", text: "Hi", images: [], calls: [], callId: "", name: ""), AppleModelAccountingMessage(role: "toolCalls", text: "", images: [], calls: [AppleModelAccountingCall(id: "c1", name: "time", arguments: "{}")], callId: "", name: ""), AppleModelAccountingMessage(role: "toolOutput", text: "noon", images: [], calls: [], callId: "c1", name: "time")],
      digest: "9fc1598a8ea5af53"
    ),
    (
      name: "mutated-message-text",
      system: "Be brief.",
      tools: [AppleModelAccountingTool(name: "time", description: "Current time", parameters: "{}")],
      messages: [AppleModelAccountingMessage(role: "user", text: "Hi!", images: [], calls: [], callId: "", name: ""), AppleModelAccountingMessage(role: "toolCalls", text: "", images: [], calls: [AppleModelAccountingCall(id: "c1", name: "time", arguments: "{}")], callId: "", name: ""), AppleModelAccountingMessage(role: "toolOutput", text: "noon", images: [], calls: [], callId: "c1", name: "time")],
      digest: "fb455d0a10755043"
    ),
  ]
}
