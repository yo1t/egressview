using System.Runtime.InteropServices;
using System.Windows;

namespace EgressView.Agent.Ui;

/// Asks Windows to start the agent again once an update that closed it is
/// done, the way it was: with its window if that was open, or only in the
/// notification area. Until 0.1.247 it always came back without the window,
/// although the installer's last page says it opens again.
internal sealed class WindowsApplicationRestart
{
    internal const string InTray = "--tray";
    // Any argument other than --tray opens the window. It is given a name
    // because an empty command line would take the registration back.
    internal const string WithWindow = "--window";

    // Allow Windows Installer / Restart Manager to restore the user's
    // process, but do not turn an app crash, hang, or OS reboot into a launch.
    private const int RestartNoCrash = 1;
    private const int RestartNoHang = 2;
    private const int RestartNoReboot = 8;

    private bool closing;

    internal WindowsApplicationRestart(Window window)
    {
        Register(window.IsVisible);
        window.IsVisibleChanged += (_, _) =>
        {
            if (window.IsVisible) closing = false;
            // Being closed by the installer hides the window too. That is not
            // the user closing it.
            if (!closing) Register(window.IsVisible);
        };
    }

    /// Windows or the installer has asked the agent to close: what is
    /// registered now is how it was, and stays.
    internal void Closing() => closing = true;

    private static void Register(bool windowIsOpen) =>
        _ = RegisterApplicationRestart(windowIsOpen ? WithWindow : InTray, RestartNoCrash | RestartNoHang | RestartNoReboot);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    private static extern int RegisterApplicationRestart(string commandLine, int flags);
}
