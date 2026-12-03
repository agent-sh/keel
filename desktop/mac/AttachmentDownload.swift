import Foundation

struct AttachmentDownload {
    let destination: URL
    private let directory: URL
    private let original: FileRevision?
    var incoming: URL { directory.appendingPathComponent(destination.lastPathComponent) }

    init(to destination: URL) throws {
        self.destination = destination
        original = try FileRevision(at: destination)
        // WebKit requires a fresh path. Keep the transfer on the destination volume for the final move.
        directory = try FileManager.default.url(for: .itemReplacementDirectory, in: .userDomainMask, appropriateFor: destination.deletingLastPathComponent(), create: true)
    }

    func finish() throws {
        defer { discard() }
        if let original {
            guard try FileRevision(at: destination) == original else {
                throw failure("The file changed while the attachment was downloading. Choose Save again to replace the current file.")
            }
            if !original.isSymbolicLink {
                _ = try FileManager.default.replaceItemAt(destination, withItemAt: incoming)
                return
            }
        }
        // Replace a selected symlink itself. A new name must still be available when we publish.
        guard renamex_np(incoming.path, destination.path, original == nil ? UInt32(RENAME_EXCL) : 0) == 0 else {
            throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
        }
    }

    func discard() { try? FileManager.default.removeItem(at: directory) }
}

private struct FileRevision: Equatable {
    let device: dev_t
    let inode: ino_t
    let size: off_t
    let seconds: Int
    let nanoseconds: Int
    let isSymbolicLink: Bool

    init?(at url: URL) throws {
        var info = stat()
        guard lstat(url.path, &info) == 0 else {
            if errno == ENOENT { return nil }
            throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
        }
        let kind = info.st_mode & S_IFMT
        guard kind == S_IFREG || kind == S_IFLNK else { throw failure("Choose a file name to save this attachment.") }
        device = info.st_dev
        inode = info.st_ino
        size = info.st_size
        seconds = info.st_mtimespec.tv_sec
        nanoseconds = info.st_mtimespec.tv_nsec
        isSymbolicLink = kind == S_IFLNK
    }
}
