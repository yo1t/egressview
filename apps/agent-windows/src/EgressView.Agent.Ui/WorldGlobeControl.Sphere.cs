using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using System.Windows.Media.Media3D;
using System.Windows.Threading;
using EgressView.Agent.Core;
using Brush = System.Windows.Media.Brush;
using Brushes = System.Windows.Media.Brushes;
using Color = System.Windows.Media.Color;
using Pen = System.Windows.Media.Pen;
using Point = System.Windows.Point;
using Size = System.Windows.Size;

namespace EgressView.Agent.Ui;

/// The globe turned by the graphics card (P3-221).
///
/// Drawing the map and every route again for each frame cost 29-32% of a core
/// with 30 days of destinations at the 15 fps setting. Here the map is six
/// pictures laid on a sphere and the near side of each route is a thin tube on
/// it; a frame changes one angle. Only what keeps its size on screen while the
/// globe turns -- the markers and the routes behind it -- is drawn again.
///
/// The drawing in OnRender stays: it is what shows until the first pictures
/// are ready, and on a session without a graphics card or over Remote Desktop,
/// where this has not been checked.
public sealed partial class WorldGlobeControl
{
    /// Null asks Windows. render-check sets it, since a build machine has no
    /// graphics card.
    internal static bool? SphereAllowed { get; set; }

    private static bool CanUseSphere => SphereAllowed ?? (RenderCapability.Tier >> 16 >= 1 && !SystemParameters.IsRemoteSession);

    // The three theme colours the map is painted with. As properties, so a
    // change of theme is noticed even while the globe stands still.
    private static readonly DependencyProperty AccentProperty = ThemeColour("Accent");
    private static readonly DependencyProperty StrokeProperty = ThemeColour("Stroke");
    private static readonly DependencyProperty SurfaceProperty = ThemeColour("Surface");

    private static DependencyProperty ThemeColour(string name) => DependencyProperty.Register(name, typeof(Brush), typeof(WorldGlobeControl),
        new PropertyMetadata(null, (target, _) => ((WorldGlobeControl)target).ThemeChanged()));

    private readonly Viewport3D viewport = new() { IsHitTestVisible = false, Visibility = Visibility.Hidden };
    private readonly OrthographicCamera camera = new() { Position = new Point3D(0, 0, 5), LookDirection = new Vector3D(0, 0, -1), UpDirection = new Vector3D(0, 1, 0) };
    private readonly AxisAngleRotation3D spin = new(new Vector3D(0, 1, 0), 0);
    private readonly AxisAngleRotation3D tip = new(new Vector3D(1, 0, 0), 0);
    private readonly Model3DGroup map = new();
    private readonly GeometryModel3D olderArcs = new();
    private readonly GeometryModel3D recentArcs = new();
    private readonly MovingLayer moving;
    // The window is resized by the pixel; the pictures wait until it stops.
    private readonly DispatcherTimer settle = new() { Interval = TimeSpan.FromMilliseconds(250) };
    private GlobePictures.Request? shown;
    private GlobePictures.Request? painting;
    private GlobePictures.Request? awaited;
    private bool paintingFailed;
    private string visitedKey = string.Empty;
    private GlobeDirection[][] arcs = [];
    private (GlobeDirection At, double Size)[] markers = [];

    protected override int VisualChildrenCount => 2;
    protected override Visual GetVisualChild(int index) => index == 0 ? viewport : moving;

    private void PrepareSphere()
    {
        var turn = new Transform3DGroup();
        turn.Children.Add(new RotateTransform3D(spin));
        turn.Children.Add(new RotateTransform3D(tip));
        var world = new Model3DGroup { Transform = turn };
        world.Children.Add(map);
        world.Children.Add(olderArcs);
        world.Children.Add(recentArcs);
        var scene = new Model3DGroup();
        // White light from everywhere: the pictures show in their own colours.
        scene.Children.Add(new AmbientLight(Colors.White));
        scene.Children.Add(world);
        viewport.Camera = camera;
        viewport.Children.Add(new ModelVisual3D { Content = scene });
        AddVisualChild(viewport);
        AddVisualChild(moving);
        settle.Tick += (_, _) => { settle.Stop(); PaintMap(); };
        SetResourceReference(AccentProperty, "AccentBrush");
        SetResourceReference(StrokeProperty, "StrokeBrush");
        SetResourceReference(SurfaceProperty, "SurfaceSecondaryBrush");
    }

    private double Radius => Math.Max(0, Math.Min(ActualWidth, ActualHeight) / 2 - 8);

    /// Pictures in another theme's colours are not shown: the drawing takes
    /// over until the new ones are ready.
    private bool SphereReady => shown is { } pictures && Wanted() is { } wanted && pictures.SameColours(wanted) && CanUseSphere;

    /// What the pictures would have to be for the globe as it is now.
    private GlobePictures.Request? Wanted() =>
        Radius > 0 && GetValue(AccentProperty) is SolidColorBrush accent && GetValue(StrokeProperty) is SolidColorBrush stroke
            && GetValue(SurfaceProperty) is SolidColorBrush surface
            ? new(Radius, VisualTreeHelper.GetDpi(this).DpiScaleX, accent.Color, stroke.Color, surface.Color,
                visitedKey)
            : null;

    private void ThemeChanged() { InvalidateVisual(); ReconcileMap(); }

    protected override void OnDpiChanged(DpiScale oldDpi, DpiScale newDpi) { base.OnDpiChanged(oldDpi, newDpi); ReconcileMap(); }

    /// Paints the pictures again if they no longer fit, once things settle.
    private void ReconcileMap()
    {
        if (!IsVisible || !CanUseSphere || paintingFailed || Wanted() is not { } wanted || wanted == shown || wanted == painting) return;
        // Asked again on every frame while the drawing turns. Starting the
        // wait over each time would keep it from ever ending.
        if (settle.IsEnabled && wanted == awaited) return;
        awaited = wanted;
        settle.Stop();
        settle.Start();
    }

    /// On a thread of its own: the pictures take 0.2 seconds, and the window
    /// must not stand still for them.
    private void PaintMap()
    {
        if (!IsVisible || painting is not null || Wanted() is not { } wanted || wanted == shown) return;
        painting = wanted;
        var painter = new Thread(() =>
        {
            GlobePictures? pictures = null;
            try { pictures = GlobePictures.Paint(wanted, atlas); }
            catch (Exception) { } // The drawing stays, which needs no pictures.
            Dispatcher.BeginInvoke(() =>
            {
                painting = null;
                if (pictures is null) { paintingFailed = true; return; }
                Show(pictures);
                ReconcileMap();
            });
            Dispatcher.CurrentDispatcher.InvokeShutdown();
        }) { IsBackground = true, Name = "Globe map" };
        painter.SetApartmentState(ApartmentState.STA);
        painter.Start();
    }

    /// For render-check, which has no window and does not wait.
    internal void PaintMapNow()
    {
        if (Wanted() is { } wanted) Show(GlobePictures.Paint(wanted, atlas));
    }

    private void Show(GlobePictures pictures)
    {
        shown = pictures.For;
        map.Children.Clear();
        foreach (var face in pictures.Faces) map.Children.Add(face);
        PlaceArcs();
        InvalidateVisual();
    }

    private void PlacePoints()
    {
        markers = points.OrderBy(point => point.Connections)
            .Select(point => (GlobeDirection.At(point.Latitude, point.Longitude), MarkerSize(point.Connections))).ToArray();
        // No home, no lines (P3-178).
        arcs = home is { } from
            ? points.Select(point => GreatCircle.Path(from, (point.Latitude, point.Longitude))
                .Select(step => GlobeDirection.At(step.Latitude, step.Longitude)).ToArray()).ToArray()
            : [];
        if (shown is not null) PlaceArcs();
    }

    private void PlaceArcs()
    {
        if (shown is not { } pictures) return;
        // The older ones first and lower, so the recent ones cross over them.
        var older = arcs.Length == 0 ? 0 : arcs.Length - recentCount;
        Place(olderArcs, arcs[..older], 0, OlderLines);
        Place(recentArcs, arcs[older..], older, RecentLines);

        void Place(GeometryModel3D model, GlobeDirection[][] lines, int above, double opacity)
        {
            model.Geometry = lines.Length > 0 ? GlobeTubes.Build(lines, 0.45 / pictures.Radius, above) : null;
            model.Material = GlobeTubes.Material(Colors.Orange, opacity);
        }
    }

    private void TurnSphere()
    {
        spin.Angle = -longitude;
        tip.Angle = HomeTilt;
        moving.InvalidateVisual();
    }

    protected override Size ArrangeOverride(Size finalSize)
    {
        viewport.Arrange(new Rect(finalSize));
        moving.Arrange(new Rect(finalSize));
        return finalSize;
    }

    /// Called with every OnRender: which of the two ways shows, and whether
    /// the pictures still fit. True when the sphere draws the globe.
    private bool RenderSphere(DrawingContext drawing, Point center, double radius)
    {
        ReconcileMap();
        var ready = SphereReady;
        viewport.Visibility = ready ? Visibility.Visible : Visibility.Hidden;
        ReconcileRate();
        if (ready)
        {
            camera.Width = ActualWidth / radius;
            drawing.DrawEllipse(((Brush)GetValue(SurfaceProperty)).Frozen(), null, center, radius, radius);
        }
        TurnSphere();
        return ready;
    }

    /// The parts that keep their size on screen while the globe turns.
    private sealed class MovingLayer : FrameworkElement
    {
        private readonly WorldGlobeControl globe;
        private readonly GlobeRim rim = new();
        private readonly Dictionary<int, Pen> rimPens = [];
        private readonly Pen homePen = new Pen(Brushes.Orange, 1.4).Frozen();

        internal MovingLayer(WorldGlobeControl globe) { this.globe = globe; IsHitTestVisible = false; }

        protected override void OnRender(DrawingContext drawing)
        {
            var radius = globe.Radius;
            if (radius <= 0 || !globe.SphereReady) return;
            var center = new Point(ActualWidth / 2, ActualHeight / 2);
            var accent = ((Brush)globe.GetValue(AccentProperty)).Frozen();
            var surface = ((Brush)globe.GetValue(SurfaceProperty)).Frozen();
            var (sinSpin, cosSpin) = Math.SinCos(globe.longitude * Math.PI / 180);
            var (sinTilt, cosTilt) = Math.SinCos(globe.HomeTilt * Math.PI / 180);
            GlobeDirection Turn(GlobeDirection p)
            {
                double x = p.X * cosSpin - p.Z * sinSpin, z = p.X * sinSpin + p.Z * cosSpin;
                return new(x, p.Y * cosTilt - z * sinTilt, p.Y * sinTilt + z * cosTilt);
            }
            Point OnScreen(GlobeDirection p) => new(center.X + p.X * radius, center.Y - p.Y * radius);

            drawing.DrawEllipse(null, new Pen(accent, 1.5).Frozen(), center, radius, radius);

            // Behind the globe a route is a stretch of the rim. It is drawn
            // round the rim, never as a straight line between two points on it.
            rim.Clear();
            foreach (var arc in globe.arcs)
            {
                double start = 0, last = 0, sweep = 0;
                var behind = false;
                foreach (var step in arc)
                {
                    var p = Turn(step);
                    if (p.Z >= 0) continue;
                    var angle = Math.Atan2(p.Y, p.X);
                    if (behind) sweep += Math.IEEERemainder(angle - last, 2 * Math.PI);
                    else { behind = true; start = angle; }
                    last = angle;
                }
                if (behind) rim.Add(start, sweep);
            }
            Point AtBin(int bin)
            {
                var (sin, cos) = Math.SinCos(bin * 2 * Math.PI / GlobeRim.Bins);
                return new(center.X + cos * radius, center.Y - sin * radius);
            }
            foreach (var (from, to, routes) in rim.Stretches())
            {
                var geometry = new StreamGeometry();
                using (var context = geometry.Open())
                {
                    context.BeginFigure(AtBin(from), isFilled: false, isClosed: false);
                    // At most a quarter turn at a time: a whole one would end
                    // where it starts, which draws nothing.
                    for (var bin = from; bin < to;)
                    {
                        bin = Math.Min(bin + GlobeRim.Bins / 4, to);
                        context.ArcTo(AtBin(bin), new Size(radius, radius), 0, isLargeArc: false, SweepDirection.Counterclockwise, isStroked: true, isSmoothJoin: false);
                    }
                }
                geometry.Freeze();
                drawing.DrawGeometry(null, RimPen(routes), geometry);
            }

            // Largest last, so the busiest place is on top of its neighbours.
            var edge = new Pen(surface, 1).Frozen();
            foreach (var (at, size) in globe.markers)
                if (Turn(at) is { Z: >= 0 } p) drawing.DrawEllipse(accent, edge, OnScreen(p), size, size);

            if (globe.home is { } place && Turn(GlobeDirection.At(place.Latitude, place.Longitude)) is { Z: >= 0 } origin)
            {
                drawing.DrawEllipse(null, homePen, OnScreen(origin), 6, 6);
                drawing.DrawEllipse(Brushes.Orange, null, OnScreen(origin), 2.4, 2.4);
            }
        }

        /// Wider as well as stronger with more routes: the soft edges of many
        /// lines on top of each other add up too.
        private Pen RimPen(int routes)
        {
            if (rimPens.TryGetValue(routes, out var pen)) return pen;
            var opacity = GlobeRim.Opacity(routes, 0.12);
            return rimPens[routes] = new Pen(new SolidColorBrush(Colors.Orange) { Opacity = opacity }.Frozen(), 0.7 + 0.8 * opacity).Frozen();
        }
    }
}
