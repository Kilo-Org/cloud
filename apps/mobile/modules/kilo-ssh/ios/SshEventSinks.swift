import Foundation

public final class TransferProgressSink: TransferProgress, @unchecked Sendable {
  private let transferId: String
  private let emit: (String, [String: Any?]) -> Void

  public init(transferId: String, emit: @escaping (String, [String: Any?]) -> Void) {
    self.transferId = transferId
    self.emit = emit
  }

  public func onProgress(transferred: UInt64, total: UInt64?) {
    emit(SshEvents.onTransferProgress, [
      "transferId": transferId,
      "transferred": Double(transferred),
      "total": total.map(Double.init),
    ])
  }
}

public final class ForwardErrorSink: ForwardSink, @unchecked Sendable {
  private let sessionId: String
  private let forwardId: String
  private let emit: (String, [String: Any?]) -> Void

  public init(sessionId: String, forwardId: String, emit: @escaping (String, [String: Any?]) -> Void) {
    self.sessionId = sessionId
    self.forwardId = forwardId
    self.emit = emit
  }

  public func onError(message: String) {
    emit(SshEvents.onForwardError, [
      "sessionId": sessionId,
      "forwardId": forwardId,
      "message": message,
    ])
  }
}
