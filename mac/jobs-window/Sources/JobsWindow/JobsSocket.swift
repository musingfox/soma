import Foundation

/// One job as soma's web WebSocket last told it: `job {card, state, fingerprint?}` (src/adapters/web/index.ts, WebMessage).
struct Job: Equatable {
    let card: String
    let state: String
    let fingerprint: String?
}

/// A client of soma's `/socket` that keeps the latest state of every job and reconnects when the connection drops.
/// soma sends every job it knows on connect and each change after, so the jobs start afresh at each connection.
/// It sends nothing: this milestone has no buttons. Callbacks run on the main queue.
final class JobsSocket: NSObject, URLSessionWebSocketDelegate {
    enum Connection: String { case connecting, open, closed }

    private let url: URL
    private let login: String?
    private let onJobs: ([Job]) -> Void
    private let onConnection: (Connection) -> Void
    private var session: URLSession!
    private var task: URLSessionWebSocketTask?
    /// The jobs in the order soma first told them, each with its latest state.
    private var jobs: [Job] = []
    private var retrySeconds = 1.0

    /// `login`, when set, is sent as `Tailscale-User-Login`, the header a serve-mode soma requires. Only a dev soma
    /// whose origin is its own loopback address takes it from a client; in front of prod, `tailscale serve` sets it.
    init(url: URL, login: String?, onJobs: @escaping ([Job]) -> Void, onConnection: @escaping (Connection) -> Void) {
        self.url = url
        self.login = login
        self.onJobs = onJobs
        self.onConnection = onConnection
        super.init()
        session = URLSession(configuration: .default, delegate: self, delegateQueue: .main)
    }

    func start() {
        var request = URLRequest(url: url)
        if let login { request.setValue(login, forHTTPHeaderField: "Tailscale-User-Login") }
        let task = session.webSocketTask(with: request)
        self.task = task
        onConnection(.connecting)
        task.resume()
        receive(on: task)
    }

    func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol protocol: String?) {
        guard webSocketTask === task else { return }
        retrySeconds = 1
        jobs = []
        onJobs(jobs)
        onConnection(.open)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        if let error { NSLog("jobs-window: %@: %@", url.absoluteString, error.localizedDescription) }
        dropped(task)
    }

    private func receive(on task: URLSessionWebSocketTask) {
        task.receive { [weak self] result in
            guard let self, task === self.task else { return }
            switch result {
            case let .success(.string(text)):
                self.handle(text)
                self.receive(on: task)
            case .success:
                self.receive(on: task)
            case .failure:
                self.dropped(task)
            }
        }
    }

    private func handle(_ text: String) {
        guard let data = text.data(using: .utf8),
              let message = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              message["type"] as? String == "job",
              let card = message["card"] as? String,
              let state = message["state"] as? String
        else { return }
        let job = Job(card: card, state: state, fingerprint: message["fingerprint"] as? String)
        if let index = jobs.firstIndex(where: { $0.card == card }) {
            guard jobs[index] != job else { return }
            jobs[index] = job
        } else {
            jobs.append(job)
        }
        onJobs(jobs)
    }

    /// The connection ended, by an error or a close: the last list stays shown, and the next attempt waits up to 30 s.
    private func dropped(_ ended: URLSessionTask) {
        guard ended === task else { return }
        task?.cancel(with: .goingAway, reason: nil)
        task = nil
        onConnection(.closed)
        let delay = retrySeconds
        retrySeconds = min(retrySeconds * 2, 30)
        DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in self?.start() }
    }
}
