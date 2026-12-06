using System.IO;
using System.Security.Cryptography;
using System.Text;
using EgressView.Agent.Core;

namespace EgressView.Agent.Ui;

/// The one AWS sign-in (Identity Center registration and token), encrypted
/// with DPAPI for this Windows user, in this user's local app data.
///
/// Not Credential Manager, where the API keys live: an entry holds at most
/// 2,560 bytes, and the registration and tokens together are larger. DPAPI with
/// the user scope is what Credential Manager itself uses underneath, so only
/// this Windows user on this PC can read it back. It never holds an AWS access
/// key or role credentials; those are kept only in memory.
internal sealed class AwsSignInFile(string path) : IAwsSignInStore
{
    private static readonly byte[] Entropy = Encoding.UTF8.GetBytes("EgressView.Agent.AwsSignIn.v1");

    internal static AwsSignInFile Default { get; } = new(Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "EgressView", "Agent", "aws-sign-in.bin"));

    public string? Load()
    {
        try
        {
            if (!File.Exists(path) || new FileInfo(path).Length > 256 * 1024) return null;
            return Encoding.UTF8.GetString(ProtectedData.Unprotect(File.ReadAllBytes(path), Entropy, DataProtectionScope.CurrentUser));
        }
        // Unreadable (another user's, or damaged) is the same as signed out.
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or CryptographicException) { return null; }
    }

    public void Save(string value)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        var temporary = path + ".tmp";
        File.WriteAllBytes(temporary, ProtectedData.Protect(Encoding.UTF8.GetBytes(value), Entropy, DataProtectionScope.CurrentUser));
        File.Move(temporary, path, true);
    }

    public void Delete()
    {
        if (File.Exists(path)) File.Delete(path);
    }
}
