using System.IO;

namespace EgressView.Agent.Ui;

/// Why asking the service failed, in the window's language.
///
/// .NET's own messages are English on every Windows, and "The operation has
/// timed out." stood at the foot of a Japanese window while the service was
/// stopped. Anything else keeps its message: it is the only clue there is.
internal static class AgentFailure
{
    /// For work that only asks the service.
    internal static string Connection(Exception exception) => $"{LocalizationManager.Text("CannotConnect")}: " +
        (exception is IOException ? LocalizationManager.Text("AgentConnectionLost") : Reason(exception));

    /// For work that also touches files, where an IOException is about the file.
    internal static string Reason(Exception exception) =>
        exception is TimeoutException ? LocalizationManager.Text("AgentNoAnswer") : exception.Message;
}
