namespace EgressView.Agent.Core;

/// A place as a direction from the middle of the globe: x to 90° east,
/// y to the north pole, z to 0°/0°.
public readonly record struct GlobeDirection(double X, double Y, double Z)
{
    public static GlobeDirection At(double latitude, double longitude)
    {
        var (sinPhi, cosPhi) = Math.SinCos(latitude * Math.PI / 180);
        var (sinLambda, cosLambda) = Math.SinCos(longitude * Math.PI / 180);
        return new(cosPhi * sinLambda, sinPhi, cosPhi * cosLambda);
    }

    internal double Dot(GlobeDirection other) => X * other.X + Y * other.Y + Z * other.Z;
}

/// One of the six square pictures the globe's map is made of (P3-221): where
/// it looks, and which way is right and up in the picture.
public readonly record struct GlobeFace(GlobeDirection Out, GlobeDirection Right, GlobeDirection Up)
{
    /// Six squares rather than one picture of latitude by longitude, which
    /// would stretch every line near the poles sideways.
    public static IReadOnlyList<GlobeFace> All { get; } =
    [
        new(new(0, 0, 1), new(1, 0, 0), new(0, 1, 0)), new(new(0, 0, -1), new(-1, 0, 0), new(0, 1, 0)),
        new(new(1, 0, 0), new(0, 0, -1), new(0, 1, 0)), new(new(-1, 0, 0), new(0, 0, 1), new(0, 1, 0)),
        new(new(0, 1, 0), new(1, 0, 0), new(0, 0, -1)), new(new(0, -1, 0), new(1, 0, 0), new(0, 0, 1)),
    ];

    /// Depth first, then right and up before dividing by it. The picture runs
    /// from -1 to 1 both ways once divided.
    private (double Depth, double Right, double Up) See(GlobeDirection point) => (point.Dot(Out), point.Dot(Right), point.Dot(Up));

    /// The stretches of a line that this picture shows, a little past its
    /// edge so that the neighbouring picture's half meets it.
    public List<List<(double X, double Y)>> Runs(IReadOnlyList<GlobeDirection> line)
    {
        var runs = new List<List<(double X, double Y)>>();
        List<(double X, double Y)>? run = null;
        foreach (var point in line)
        {
            var (depth, right, up) = See(point);
            if (depth < 0.2 || Math.Abs(right) > 1.4 * depth || Math.Abs(up) > 1.4 * depth) { run = null; continue; }
            if (run is null) runs.Add(run = []);
            run.Add((right / depth, up / depth));
        }
        runs.RemoveAll(points => points.Count < 2);
        return runs;
    }

    /// The part of an outline that falls in this picture, or empty.
    ///
    /// Cut in space, before it is flattened: a country reaching past the edge
    /// keeps its true outline, and one behind the picture cannot turn inside
    /// out by being divided by a depth below zero.
    public List<(double X, double Y)> Clip(IReadOnlyList<GlobeDirection> ring)
    {
        var polygon = new List<(double Depth, double Right, double Up)>(ring.Count);
        foreach (var point in ring) polygon.Add(See(point));
        const double reach = 1.02;
        ReadOnlySpan<(double Depth, double Right, double Up)> sides = [(1, 0, 0), (reach, -1, 0), (reach, 1, 0), (reach, 0, -1), (reach, 0, 1)];
        foreach (var side in sides)
        {
            double Inside((double Depth, double Right, double Up) p, (double Depth, double Right, double Up) s) =>
                p.Depth * s.Depth + p.Right * s.Right + p.Up * s.Up - 1e-3;
            var kept = new List<(double Depth, double Right, double Up)>(polygon.Count + 4);
            for (var index = 0; index < polygon.Count; index++)
            {
                var from = polygon[index];
                var to = polygon[(index + 1) % polygon.Count];
                double before = Inside(from, side), after = Inside(to, side);
                if (before >= 0) kept.Add(from);
                if (before >= 0 == after >= 0) continue;
                var part = before / (before - after);
                kept.Add((from.Depth + (to.Depth - from.Depth) * part, from.Right + (to.Right - from.Right) * part, from.Up + (to.Up - from.Up) * part));
            }
            polygon = kept;
            if (polygon.Count < 3) return [];
        }
        return polygon.ConvertAll(p => (p.Right / p.Depth, p.Up / p.Depth));
    }
}

/// Which destinations were reached in the last hour, when the globe shows a
/// longer period (P3-221). Over a month every place is on it, and nothing said
/// which of them this PC is talking to now.
public static class GlobeLastHour
{
    public const int Minutes = 60;

    /// With an hour or less chosen every place is as recent as the next.
    public static bool Applies(int selectedMinutes) => selectedMinutes > Minutes;

    /// The recent ones last, so that their lines lie on top, and how many.
    public static (IReadOnlyList<GlobePoint> Points, int Recent) Order(IReadOnlyList<GlobePoint> points, IReadOnlyList<GlobePoint> lastHour)
    {
        var recent = lastHour.Select(point => (point.Latitude, point.Longitude)).ToHashSet();
        var ordered = points.OrderBy(point => recent.Contains((point.Latitude, point.Longitude))).ToArray();
        return (ordered, ordered.Count(point => recent.Contains((point.Latitude, point.Longitude))));
    }
}

public static class GlobeOutline
{
    /// A line on the map with no step longer than a few degrees, so that it
    /// follows the globe instead of cutting under its surface.
    public static GlobeDirection[] Along(IReadOnlyList<(double Lat, double Lon)> line, double step = 3)
    {
        var result = new List<GlobeDirection>(line.Count);
        for (var index = 0; index < line.Count; index++)
        {
            var (latitude, longitude) = line[index];
            result.Add(GlobeDirection.At(latitude, longitude));
            if (index + 1 == line.Count) break;
            double up = line[index + 1].Lat - latitude, across = line[index + 1].Lon - longitude;
            // From one side of the date line to the other is no distance.
            if (Math.Abs(across) > 180) continue;
            var pieces = (int)(Math.Max(Math.Abs(up), Math.Abs(across)) / step) + 1;
            for (var piece = 1; piece < pieces; piece++)
                result.Add(GlobeDirection.At(latitude + up * piece / pieces, longitude + across * piece / pieces));
        }
        return [.. result];
    }
}

/// How many routes run behind each stretch of the globe's rim.
///
/// Every route to the far side is drawn faintly against the rim. With a month
/// of destinations that is a couple of hundred lines on top of each other,
/// each drawn again every frame. Counting them first leaves one line for each
/// stretch where the count is the same.
public sealed class GlobeRim
{
    public const int Bins = 180;
    private readonly int[] steps = new int[Bins + 1];

    public void Clear() => Array.Clear(steps);

    /// From one angle, in radians, on through the signed sweep.
    public void Add(double from, double sweep)
    {
        const double turn = 2 * Math.PI;
        var start = Math.Min(from, from + sweep);
        start -= Math.Floor(start / turn) * turn;
        var first = (int)Math.Round(start / turn * Bins);
        var last = (int)Math.Round((start + Math.Min(Math.Abs(sweep), turn)) / turn * Bins);
        if (last == first) return;
        steps[first]++;
        if (last <= Bins) { steps[last]--; return; }
        steps[Bins]--;
        steps[0]++;
        steps[last - Bins]--;
    }

    /// The part of a route, turned the way the globe is, that is behind it.
    public void AddBehind(ReadOnlySpan<GlobeDirection> route)
    {
        double start = 0, last = 0, sweep = 0;
        var behind = false;
        foreach (var point in route)
        {
            if (point.Z >= 0) continue;
            var angle = Math.Atan2(point.Y, point.X);
            if (behind) sweep += Math.IEEERemainder(angle - last, 2 * Math.PI);
            else { behind = true; start = angle; }
            last = angle;
        }
        if (behind) Add(start, sweep);
    }

    /// Moves every point behind the globe to where the route goes out of
    /// sight. A route is less than half way round, so it does that only once.
    public static void HoldAtRim(Span<GlobeDirection> route)
    {
        for (var index = 1; index < route.Length; index++)
        {
            var (near, next) = (route[index - 1], route[index]);
            if (near.Z >= 0 == next.Z >= 0) continue;
            var part = near.Z / (near.Z - next.Z);
            double x = near.X + (next.X - near.X) * part, y = near.Y + (next.Y - near.Y) * part, length = Math.Sqrt(x * x + y * y);
            var rim = length < 1e-12 ? near with { Z = 0 } : new GlobeDirection(x / length, y / length, 0);
            foreach (ref var point in route)
                if (point.Z < 0) point = rim;
            return;
        }
        // All of it behind: nothing to see, so nothing to draw.
        if (route.Length > 0 && route[0].Z < 0) route.Fill(route[0]);
    }

    /// Each stretch with any route behind it, as bins, and how many.
    public IEnumerable<(int From, int To, int Routes)> Stretches()
    {
        var routes = 0;
        var since = 0;
        for (var bin = 0; bin <= Bins; bin++)
        {
            if (bin < Bins && steps[bin] == 0) continue;
            if (routes > 0 && bin > since) yield return (since, bin, routes);
            routes += steps[bin];
            since = bin;
        }
    }

    /// What <paramref name="routes"/> faint lines on top of each other look
    /// like as one.
    public static double Opacity(int routes, double each) => 1 - Math.Pow(1 - each, routes);
}
