using System.Windows.Threading;

namespace EgressView.Agent.Ui;

internal static class FrameTimer
{
    /// A timer for something that moves on screen.
    ///
    /// One made without a priority waits until no input is left, and a moving
    /// mouse is input: the globe fell from 12.7 frames a second to 1.2, and
    /// stood still for up to 2.6 seconds, with a mouse that reports 1,000
    /// moves a second. Drawing comes before input, so this does too.
    public static DispatcherTimer Every(TimeSpan interval) => new(DispatcherPriority.Render) { Interval = interval };
}
