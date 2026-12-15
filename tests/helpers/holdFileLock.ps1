# Holds a file open the way another program (a media player, an editor) does: readable, but
# without delete sharing, so the file cannot be moved or deleted until a line arrives on stdin.
# Used by tests/helpers/fileLock.js. (Node itself opens every file with full sharing, so a
# lock that blocks a move needs a second program.)
param([Parameter(Mandatory = $true)][string]$Path)

$stream = [System.IO.File]::Open($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::Read)
try {
    [Console]::Out.WriteLine("locked")
    [Console]::Out.Flush()
    [Console]::In.ReadLine() | Out-Null
}
finally {
    $stream.Close()
}
