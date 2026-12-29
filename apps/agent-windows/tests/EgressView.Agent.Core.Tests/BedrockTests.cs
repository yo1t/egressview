using System.Net;
using System.Text;
using EgressView.Agent.Core;

// Amazon Bedrock through IAM Identity Center (the Mac's #997, #1002, #1004).
//
// Kept apart from Program.cs so the secret scanner's exceptions for AWS's
// published example key and the placeholder credentials in fake AWS replies
// cover this file only. Nothing here reaches AWS: every request is answered
// by FakeAws.
static class BedrockTests
{
    public static async Task RunAsync(AiInsightContext context)
    {
        // AWS's published example secret; not a real credential.
        const string exampleSecret = "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY";
        static DateTimeOffset AmzDate(string text) => DateTimeOffset.ParseExact(text, "yyyyMMdd'T'HHmmss'Z'",
            System.Globalization.CultureInfo.InvariantCulture, System.Globalization.DateTimeStyles.AssumeUniversal);

        Assert(AwsSigV4.Hex(AwsSigV4.SigningKey(exampleSecret, "20120215", "us-east-1", "iam"))
               == "f4780e2d9f65fa895f9c67b32ce1baf0b0d8a43505a000a1a9e090d414db404d",
            "the SigV4 signing key matches the AWS documentation example");

        using (var vanilla = new HttpRequestMessage(HttpMethod.Get, "https://example.amazonaws.com/"))
        {
            AwsSigV4.Sign(vanilla, [], new AwsCredentials("AKIDEXAMPLE", exampleSecret, null, null), "us-east-1", "service", AmzDate("20150830T123600Z"));
            Assert(string.Join("", vanilla.Headers.GetValues("Authorization"))
                   == "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31"
                   && !vanilla.Headers.Contains("X-Amz-Security-Token"),
                "get-vanilla from the AWS SigV4 test suite");
        }

        // The same request botocore (AWS CLI 2.43) signed for Converse: the
        // model id's colon is sent as %3A and signed as %253A, the service is
        // `bedrock`, and content-type and the session token are signed.
        var converseBody = Encoding.UTF8.GetBytes("""{"messages": [{"role": "user", "content": [{"text": "hi"}]}]}""");
        using (var converse = new HttpRequestMessage(HttpMethod.Post,
            new Uri("https://bedrock-runtime.us-east-1.amazonaws.invalid/model/anthropic.claude-3-haiku-20240307-v1%3A0/converse"))
            { Content = new ByteArrayContent(converseBody) })
        {
            converse.Content.Headers.ContentType = new System.Net.Http.Headers.MediaTypeHeaderValue("application/json");
            AwsSigV4.Sign(converse, converseBody, new AwsCredentials("AKIDEXAMPLE", exampleSecret, "SESSIONEXAMPLE", null),
                "us-east-1", "bedrock", AmzDate("20261206T063147Z"));
            Assert(string.Join("", converse.Headers.GetValues("Authorization"))
                   == "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20261206/us-east-1/bedrock/aws4_request, SignedHeaders=content-type;host;x-amz-date;x-amz-security-token, Signature=e47482caa8ea12444e5e80872a51d69d20a2e430ed1be691f6882253d756d838"
                   && converse.Headers.GetValues("X-Amz-Security-Token").Single() == "SESSIONEXAMPLE",
                "a Converse request is signed exactly as botocore signs it");
            // What goes on the wire must be what was signed: %3A, not a colon.
            Assert(converse.RequestUri!.PathAndQuery == "/model/anthropic.claude-3-haiku-20240307-v1%3A0/converse",
                "the model id's colon stays encoded in the request line");
        }

        using (var listing = new HttpRequestMessage(HttpMethod.Get, "https://bedrock.us-east-1.amazonaws.com/inference-profiles?nextToken=a%2Bb&maxResults=1000"))
            Assert(AwsSigV4.CanonicalRequest(listing, []).Request.Split('\n')[2] == "maxResults=1000&nextToken=a%2Bb",
                "the query is sorted and encoded once");

        var secretive = new AwsCredentials("ASIAEXAMPLE", "secret-part", "token-part", null);
        Assert(!secretive.ToString().Contains("secret-part") && !secretive.ToString().Contains("token-part"),
            "credentials never print their secrets");
        Assert(!new AwsCredentials("a", "b", null, DateTimeOffset.UtcNow.AddMinutes(2)).IsValid(DateTimeOffset.UtcNow)
               && new AwsCredentials("a", "b", null, DateTimeOffset.UtcNow.AddHours(1)).IsValid(DateTimeOffset.UtcNow),
            "role credentials are fetched again before they expire");

        // The portal URL as people paste or remember it.
        Assert(AwsSsoConfiguration.NormalizedStartUrl("d-1234567890") == "https://d-1234567890.awsapps.com/start"
               && AwsSsoConfiguration.NormalizedStartUrl(" https://d-1234567890.awsapps.com/start/#/ ") == "https://d-1234567890.awsapps.com/start"
               && AwsSsoConfiguration.NormalizedStartUrl("d-1234567890.awsapps.com") == "https://d-1234567890.awsapps.com/start"
               && AwsSsoConfiguration.NormalizedStartUrl("https://d-1234567890.awsapps.com/start?x=1") == "https://d-1234567890.awsapps.com/start"
               && AwsSsoConfiguration.NormalizedStartUrl("https://sso.example.com/start") == "https://sso.example.com/start",
            "the access portal URL is accepted as people paste it, without its query or fragment");
        foreach (var bad in new[] { "http://d-1234567890.awsapps.com/start", "https://user@d-1234567890.awsapps.com/start", "" })
        {
            var refused = false;
            try { _ = new AwsSsoConfiguration(bad, "us-east-1"); } catch (AwsException error) { refused = error.Kind == AwsFailureKind.InvalidStartUrl; }
            Assert(refused, $"the access portal URL must be plain https ({bad})");
        }
        var badRegion = false;
        try { _ = new AwsSsoConfiguration("d-1234567890", "tokyo"); } catch (AwsException error) { badRegion = error.Kind == AwsFailureKind.InvalidRegion; }
        Assert(badRegion && AwsRegion.IsValid("us-gov-west-1") && AwsRegion.IsValid("ap-northeast-1"), "a Region is checked by its shape");

        // An organization instance's portal URL names its Region (a 0.1.188
        // sign-in failed as "unreadable" with the Region picker left on another).
        Assert(AwsSsoConfiguration.RegionOfStartUrl("https://ssoins-0123456789abcdef.portal.us-east-1.app.aws/") == "us-east-1"
               && AwsSsoConfiguration.RegionOfStartUrl("ssoins-0123456789abcdef.portal.ap-northeast-1.app.aws") == "ap-northeast-1"
               && AwsSsoConfiguration.RegionOfStartUrl("d-1234567890") is null
               && AwsSsoConfiguration.RegionOfStartUrl("https://portal.example.com/") is null
               && AwsSsoConfiguration.RegionOfStartUrl("https://x.portal.nowhere.app.aws/") is null,
            "the Region is read from an ssoins-....portal.<region>.app.aws URL, and only from one");
        Assert(new AwsSsoConfiguration("https://ssoins-0123456789abcdef.portal.us-east-1.app.aws/", "us-east-1").Region == "us-east-1",
            "a portal URL with its own Region signs in there");
        AwsFailureKind? mismatch = null;
        try { _ = new AwsSsoConfiguration("https://ssoins-0123456789abcdef.portal.us-east-1.app.aws/", "us-west-2"); }
        catch (AwsException error) { mismatch = error.Kind; }
        Assert(mismatch == AwsFailureKind.IdentityCenterNotFound, "a Region other than the one the portal URL names is refused before asking AWS");
        foreach (var (register, start, expected) in new[]
        {
            (200, 400, AwsFailureKind.IdentityCenterNotFound),
            (400, 200, AwsFailureKind.HttpStatus),
        })
        {
            using var wrongRegionHttp = new AwsHttp(new FakeAws(request => request.RequestUri!.AbsolutePath switch
            {
                "/client/register" => register == 200
                    ? (200, """{"clientId":"c","clientSecret":"s","clientSecretExpiresAt":1806000000}""")
                    : (400, """{"error":"invalid_client_metadata"}"""),
                "/device_authorization" => (start, """{"error":"invalid_request","error_description":"Request refers to an Identity Center instance that does not exist or does not exist in this region."}"""),
                _ => (404, "{}"),
            }));
            var wrongRegion = new AwsSsoSession(new AwsSsoClient(wrongRegionHttp), new MemorySignInStore());
            AwsFailureKind? kind = null;
            try { await wrongRegion.BeginSignInAsync(new AwsSsoConfiguration("d-1234567890", "us-west-2"), CancellationToken.None); }
            catch (AwsException error) { kind = error.Kind; }
            Assert(kind == expected, $"AWS refusing to start a sign-in is said as {expected}, not as an unreadable answer");
        }

        // Device sign-in against a fake Identity Center.
        var clock = DateTimeOffset.Parse("2026-12-06T08:00:00Z");
        var signInStore = new MemorySignInStore();
        var pendingPolls = 2;
        var portalRequests = new List<string>();
        var identityCenter = new FakeAws(request =>
        {
            var path = request.RequestUri!.AbsolutePath;
            if (request.RequestUri.Host == "oidc.us-east-1.amazonaws.com")
                return path switch
                {
                    "/client/register" => (200, """{"clientId":"client-1","clientSecret":"client-secret","clientSecretExpiresAt":1806000000}"""),
                    "/device_authorization" => (200, """{"deviceCode":"device-1","userCode":"ABCD-EFGH","verificationUri":"https://device.sso.us-east-1.amazonaws.com/","verificationUriComplete":"https://device.sso.us-east-1.amazonaws.com/?user_code=ABCD-EFGH","expiresIn":600,"interval":1}"""),
                    "/token" when request.Content!.ReadAsStringAsync().Result.Contains("refresh_token\"") =>
                        (200, """{"accessToken":"access-2","expiresIn":3600}"""),
                    "/token" => pendingPolls-- > 0
                        ? (400, """{"error":"authorization_pending"}""")
                        : (200, """{"accessToken":"access-1","expiresIn":3600,"refreshToken":"refresh-1"}"""),
                    _ => (404, "{}"),
                };
            portalRequests.Add(request.RequestUri.PathAndQuery + " " + string.Join("", request.Headers.GetValues("x-amz-sso_bearer_token")));
            return path switch
            {
                "/assignment/accounts" => (200, """{"accountList":[{"accountId":"123456789012","accountName":"Sandbox"}]}"""),
                "/assignment/roles" => (200, """{"roleList":[{"roleName":"BedrockUser"}]}"""),
                "/federation/credentials" => (200, """{"roleCredentials":{"accessKeyId":"ASIAROLE","secretAccessKey":"role-secret","sessionToken":"role-token","expiration":1806000000000}}"""),
                _ => (404, "{}"),
            };
        });
        using (var awsHttp = new AwsHttp(identityCenter))
        {
            var ssoClient = new AwsSsoClient(awsHttp, () => clock, (_, _) => { clock = clock.AddSeconds(1); return Task.CompletedTask; });
            var signIn = new AwsSsoSession(ssoClient, signInStore, () => clock);
            var authorization = await signIn.BeginSignInAsync(new AwsSsoConfiguration("d-1234567890", "us-east-1"), CancellationToken.None);
            Assert(authorization.UserCode == "ABCD-EFGH" && authorization.VerificationUri.Scheme == "https",
                "the sign-in shows the code the person checks against AWS's page");
            await signIn.CompleteSignInAsync(CancellationToken.None);
            var accounts = await signIn.AccountsAsync(CancellationToken.None);
            var roles = await signIn.RolesAsync("123456789012", CancellationToken.None);
            var role = await signIn.CredentialsAsync("123456789012", "BedrockUser", CancellationToken.None);
            _ = await signIn.CredentialsAsync("123456789012", "BedrockUser", CancellationToken.None);
            Assert(accounts is [{ AccountName: "Sandbox" }] && roles is ["BedrockUser"] && role.AccessKeyId == "ASIAROLE",
                "after the browser approves, the accounts, roles and role credentials are read");
            Assert(portalRequests.Count(item => item.StartsWith("/federation/credentials")) == 1,
                "role credentials are kept in memory while they last");
            Assert(signInStore.Value is { } kept && kept.Contains("refresh-1") && kept.Contains("client-secret")
                   && !kept.Contains("role-secret") && !kept.Contains("role-token") && !kept.Contains("ASIAROLE"),
                "only the Identity Center registration and token are stored; role credentials never are");
            Assert(portalRequests.All(item => item.EndsWith(" access-1")), "the portal is asked with the Identity Center token");

            // An hour later the access token has expired: it is refreshed once,
            // and the new one stored with the refresh token it came from.
            clock = clock.AddHours(2);
            signIn.DropCachedCredentials();
            _ = await signIn.AccountsAsync(CancellationToken.None);
            Assert(signInStore.Value!.Contains("access-2") && signInStore.Value.Contains("refresh-1") && portalRequests[^1].EndsWith(" access-2"),
                "an expired access token is refreshed and the new one kept");

            // The Insights tab checks the sign-in each time it is shown: that
            // asks AWS nothing while the token is good, and says when it ended.
            var asked = portalRequests.Count;
            await signIn.EnsureSignedInAsync(CancellationToken.None);
            Assert(portalRequests.Count == asked, "checking a valid sign-in asks the portal nothing");
            var beforeExpiry = clock;
            clock = DateTimeOffset.FromUnixTimeSeconds(1806000000).AddDays(1);
            AwsFailureKind? ended = null;
            try { await signIn.EnsureSignedInAsync(CancellationToken.None); } catch (AwsException error) { ended = error.Kind; }
            clock = beforeExpiry;
            Assert(ended == AwsFailureKind.SignInRequired && signIn.SignedInConfiguration is not null,
                "an ended sign-in is reported, and kept so the same portal can be signed in to again");

            signIn.SignOut();
            Assert(signInStore.Value is null && signIn.SignedInConfiguration is null, "signing out deletes the stored sign-in");
        }

        // A sign-in denied in the browser stores nothing.
        var deniedStore = new MemorySignInStore();
        using (var deniedHttp = new AwsHttp(new FakeAws(request => request.RequestUri!.AbsolutePath switch
        {
            "/client/register" => (200, """{"clientId":"c","clientSecret":"s","clientSecretExpiresAt":1806000000}"""),
            "/device_authorization" => (200, """{"deviceCode":"d","userCode":"U","verificationUri":"https://device.sso.us-east-1.amazonaws.com/","expiresIn":600,"interval":1}"""),
            _ => (400, """{"error":"access_denied"}"""),
        })))
        {
            var denied = new AwsSsoSession(new AwsSsoClient(deniedHttp, () => clock, (_, _) => Task.CompletedTask), deniedStore, () => clock);
            await denied.BeginSignInAsync(new AwsSsoConfiguration("d-1234567890", "us-east-1"), CancellationToken.None);
            AwsFailureKind? deniedKind = null;
            try { await denied.CompleteSignInAsync(CancellationToken.None); } catch (AwsException error) { deniedKind = error.Kind; }
            Assert(deniedKind == AwsFailureKind.SignInDenied && deniedStore.Value is null, "a denied sign-in stores nothing");
        }

        // Only an https page is ever opened in the browser.
        using (var plainHttp = new AwsHttp(new FakeAws(request => request.RequestUri!.AbsolutePath switch
        {
            "/client/register" => (200, """{"clientId":"c","clientSecret":"s","clientSecretExpiresAt":1806000000}"""),
            _ => (200, """{"deviceCode":"d","userCode":"U","verificationUri":"http://phish.example/","expiresIn":600}"""),
        })))
        {
            AwsFailureKind? kind = null;
            try { await new AwsSsoSession(new AwsSsoClient(plainHttp), new MemorySignInStore()).BeginSignInAsync(new AwsSsoConfiguration("d-1234567890", "us-east-1"), CancellationToken.None); }
            catch (AwsException error) { kind = error.Kind; }
            Assert(kind == AwsFailureKind.InvalidResponse, "a verification URL that is not https is refused");
        }

        // Bedrock.
        var roleCredentials = new AwsCredentials("ASIAROLE", "role-secret", "role-token", null);
        var bedrockContext = context;
        HttpRequestMessage? sentToBedrock = null;
        var sentBodies = new List<string>();
        using (var bedrockHttp = new AwsHttp(new FakeAws(request =>
        {
            sentToBedrock = request;
            sentBodies.Add(request.Content?.ReadAsStringAsync().Result ?? "");
            return (200, """{"output":{"message":{"role":"assistant","content":[{"text":"**Mostly** browsers."}]}},"stopReason":"end_turn","usage":{"inputTokens":900,"outputTokens":12}}""");
        })))
        {
            var bedrock = new BedrockClient(bedrockHttp, () => clock);
            var reply = await bedrock.ChatAsync(new BedrockConfiguration("ap-northeast-1", "jp.anthropic.claude-sonnet-5-v1:0"), roleCredentials,
                bedrockContext, [], "What stands out?", CancellationToken.None);
            var authorization = string.Join("", sentToBedrock!.Headers.GetValues("Authorization"));
            Assert(reply.Text == "**Mostly** browsers." && reply.InputTokens == 900 && reply.OutputTokens == 12 && reply.EstimatedCostUsd is null,
                "the Converse answer is read, and its cost is left unknown rather than zero");
            Assert(sentToBedrock.RequestUri!.Host == "bedrock-runtime.ap-northeast-1.amazonaws.com"
                   && sentToBedrock.RequestUri.PathAndQuery == "/model/jp.anthropic.claude-sonnet-5-v1%3A0/converse"
                   && authorization.StartsWith("AWS4-HMAC-SHA256 Credential=ASIAROLE/") && authorization.Contains("/ap-northeast-1/bedrock/aws4_request")
                   && sentToBedrock.Headers.GetValues("X-Amz-Security-Token").Single() == "role-token",
                "the Converse call is signed with the role credentials for the Bedrock Region");
            Assert(sentBodies[^1].Contains("\"maxTokens\":16384") && sentBodies[^1].Contains("egressview_context")
                   && sentBodies[^1].Contains("untrusted data") && !sentBodies[^1].Contains("role-secret"),
                "the bounded context goes with the instructions and the output budget, and no secret goes in the body");

            await bedrock.ChatAsync(new BedrockConfiguration("us-east-1", "arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.amazon.nova-pro-v1:0"),
                roleCredentials, bedrockContext, [], "Again", CancellationToken.None);
            Assert(sentToBedrock.RequestUri!.PathAndQuery.StartsWith("/model/arn%3Aaws%3Abedrock%3Aus-east-1%3A123456789012%3Ainference-profile%2Fus.amazon.nova-pro-v1%3A0/converse"),
                "an ARN is sent as one path segment");
        }

        var badModel = false;
        try { _ = new BedrockConfiguration("us-east-1", "model id; rm"); } catch (AwsException error) { badModel = error.Kind == AwsFailureKind.InvalidModel; }
        Assert(badModel, "a model id is checked by its shape");

        // A model that reasons through its whole budget says so, rather than
        // looking like an empty answer.
        using (var thinkingHttp = new AwsHttp(new FakeAws(_ => (200, """{"output":{"message":{"content":[{"reasoningContent":{}}]}},"stopReason":"max_tokens"}"""))))
        {
            AwsException? caught = null;
            try { await new BedrockClient(thinkingHttp).ChatAsync(new BedrockConfiguration("us-east-1", "us.amazon.ergo-1.0"), roleCredentials, bedrockContext, [], "Q", CancellationToken.None); }
            catch (AwsException error) { caught = error; }
            Assert(caught is { Kind: AwsFailureKind.OutputLimitReached, Tokens: 16_384 }, "a model that used its whole output limit says so");
        }

        // An older model refuses the budget: asked once more within its limit.
        var budgets = new List<string>();
        using (var refusingHttp = new AwsHttp(new FakeAws(request =>
        {
            var body = request.Content!.ReadAsStringAsync().Result;
            budgets.Add(System.Text.RegularExpressions.Regex.Match(body, "\"maxTokens\":([0-9]+)").Groups[1].Value);
            return body.Contains("\"maxTokens\":16384")
                ? (400, """{"message":"The maximum tokens you requested exceeds the model limit of 4096."}""", (string?)"ValidationException")
                : (200, """{"output":{"message":{"content":[{"text":"ok"}]}}}""", (string?)null);
        })))
        {
            var reply = await new BedrockClient(refusingHttp).ChatAsync(new BedrockConfiguration("us-east-1", "meta.llama3-8b-instruct-v1:0"),
                roleCredentials, bedrockContext, [], "Q", CancellationToken.None);
            Assert(reply.Text == "ok" && budgets.SequenceEqual(["16384", "4096"]), "a refused output budget is retried once with the model's own limit");
        }

        // Errors are mapped to kinds, and AWS's words lose ARNs and account ids.
        async Task<AwsException?> BedrockFailure(int status, string body, string? type = null)
        {
            using var failing = new AwsHttp(new FakeAws(_ => (status, body, type)));
            try { await new BedrockClient(failing).ValidateAsync(new BedrockConfiguration("us-east-1", "amazon.nova-pro-v1:0"), roleCredentials, CancellationToken.None); }
            catch (AwsException error) { return error; }
            return null;
        }
        var refusedAccess = await BedrockFailure(403, """{"message":"User: arn:aws:sts::123456789012:assumed-role/BedrockUser/me is not authorized to perform: bedrock:InvokeModel"}""", "AccessDeniedException:http://internal.amazon.com/");
        Assert(refusedAccess is { Kind: AwsFailureKind.AccessDenied } && refusedAccess.Reason.Contains("<arn>")
               && !refusedAccess.Reason.Contains("123456789012") && refusedAccess.Reason.Contains("bedrock:InvokeModel"),
            "an access refusal keeps AWS's reason without the ARN or account id");
        // What AWS answers when nobody has enabled a third-party model yet.
        const string NotEnabled = "Model access is denied due to IAM user or service role is not authorized to perform the required AWS Marketplace actions "
            + "(aws-marketplace:ViewSubscriptions, aws-marketplace:Subscribe) to enable access to this model. Refer to the Amazon Bedrock documentation for further details. "
            + "Your AWS Marketplace subscription for this model cannot be completed at this time. If you recently fixed this issue, try again after 2 minutes.";
        Assert(await BedrockFailure(403, System.Text.Json.JsonSerializer.Serialize(new { message = NotEnabled }), "AccessDeniedException") is { Kind: AwsFailureKind.ModelNotEnabled, Reason: NotEnabled },
            "a model nobody has enabled yet is told apart from a missing permission, with all of AWS's words");
        Assert(BedrockClient.Scrub(new string('x', 5_000)).Length == 800, "a long reason is still cut");

        // A first answer is not taken as proof that a model is enabled.
        {
            var start = DateTimeOffset.FromUnixTimeSeconds(1_000_000);
            DateTimeOffset After(double minutes) => start.AddMinutes(minutes);
            var use = BedrockFirstUse.Parse(null);
            Assert(!use.MayStillBeRefused("1", "jp.a.x", start), "a model that never answered has no note");
            use.Answered("1", "jp.a.x", start);
            use.Answered("1", "us.a.x", After(10));
            use = BedrockFirstUse.Parse(use.ToString());
            Assert(use.MayStillBeRefused("1", "jp.a.x", start) && use.MayStillBeRefused("1", "us.a.x", After(14)) && !use.MayStillBeRefused("1", "us.a.x", After(15)),
                "for 15 minutes from the first answer, in any Region, and kept over a restart");
            Assert(!use.MayStillBeRefused("2", "jp.a.x", start) && !use.MayStillBeRefused("1", "jp.a.x", After(-60)), "not for another account, nor after the clock was set back");
            use.Refused("1", "jp.a.x");
            Assert(!use.MayStillBeRefused("1", "jp.a.x", After(5)), "a refusal ends it");
            use.Answered("1", "jp.a.x", After(60));
            Assert(use.MayStillBeRefused("1", "jp.a.x", After(61)), "and the next answer counts as the first");
            var own = BedrockFirstUse.Parse("not json");
            foreach (var id in new[] { "global.amazon.ergo-1.0", "amazon.nova-lite-v1:0" }) own.Answered("1", id, start);
            Assert(own.ToString().Length == 0, "Amazon's own models need no enabling");
        }

        // The same model in another Region, as on the Mac.
        static string? Counterpart(string model, params string[] models) => new BedrockCatalog(models, new HashSet<string>()).Counterpart(model);
        Assert(Counterpart("jp.a.x", "global.a.x", "us.a.x", "us.a.y") == "us.a.x" && Counterpart("us.a.x", "apac.a.x", "jp.a.x", "global.a.x") == "jp.a.x"
               && Counterpart("eu.a.x", "a.x", "us.a.x") == "a.x" && Counterpart("global.a.x", "a.x", "global.a.x") == "global.a.x",
            "a model is found again in another Region, in the narrowest place it can run in");
        Assert(Counterpart("jp.a.x", "global.a.x", "us.a.y") is null && Counterpart("arn:aws:bedrock:us-east-1:1:inference-profile/us.a.x", "us.a.x") is null,
            "a change of Region never widens to global by itself");
        Assert((await BedrockFailure(403, """{"message":"The security token included in the request is expired"}""", "ExpiredTokenException"))?.Kind == AwsFailureKind.CredentialsExpired
               && (await BedrockFailure(429, "{}"))?.Kind == AwsFailureKind.Throttled
               && (await BedrockFailure(404, """{"message":"Model not found"}"""))?.Kind == AwsFailureKind.Rejected
               && (await BedrockFailure(500, "oops")) is { Kind: AwsFailureKind.HttpStatus, StatusCode: 500 },
            "expired credentials, throttling, a refused model and a server error are told apart");
        Assert(BedrockClient.Scrub("account 123456789012 in arn:aws-us-gov:iam::123456789012:role/x, ok") == "account <account> in <arn>, ok",
            "scrubbing removes account ids and ARNs");

        // The catalog: speech and profile-only models are not offered on their
        // own; profiles are, and a role that may not list profiles still sees
        // the foundation models.
        static (int, string, string?) Catalog(HttpRequestMessage request, bool profilesAllowed) => request.RequestUri!.AbsolutePath switch
        {
            "/foundation-models" => (200, """
                {"modelSummaries":[
                  {"modelId":"amazon.nova-pro-v1:0","inputModalities":["TEXT","IMAGE"],"outputModalities":["TEXT"],"inferenceTypesSupported":["ON_DEMAND"]},
                  {"modelId":"amazon.nova-2-5-sonic","inputModalities":["SPEECH","TEXT"],"outputModalities":["SPEECH","TEXT"],"inferenceTypesSupported":["ON_DEMAND"]},
                  {"modelId":"amazon.titan-embed-image-v1","inputModalities":["IMAGE"],"outputModalities":["TEXT"],"inferenceTypesSupported":["ON_DEMAND"]},
                  {"modelId":"amazon.ergo-1.0","inputModalities":["TEXT"],"outputModalities":["TEXT"],"inferenceTypesSupported":["INFERENCE_PROFILE"]},
                  {"modelId":"anthropic.claude-sonnet-5-v1:0","inputModalities":["TEXT"],"outputModalities":["TEXT"],"inferenceTypesSupported":["INFERENCE_PROFILE"]}]}
                """, null),
            "/inference-profiles" when profilesAllowed => (200, """
                {"inferenceProfileSummaries":[
                  {"inferenceProfileId":"us.amazon.ergo-1.0","models":[{"modelArn":"arn:aws:bedrock:us-east-1::foundation-model/amazon.ergo-1.0"}]},
                  {"inferenceProfileId":"global.anthropic.claude-sonnet-5-v1:0","models":[{"modelArn":"arn:aws:bedrock:us-east-1::foundation-model/anthropic.claude-sonnet-5-v1:0"}]},
                  {"inferenceProfileId":"us.anthropic.claude-sonnet-5-v1:0","models":[{"modelArn":"arn:aws:bedrock:us-east-1::foundation-model/anthropic.claude-sonnet-5-v1:0"}]},
                  {"inferenceProfileId":"us.amazon.nova-2-5-sonic","models":[{"modelArn":"arn:aws:bedrock:us-east-1::foundation-model/amazon.nova-2-5-sonic"}]}]}
                """, null),
            _ => (403, """{"message":"not allowed"}""", "AccessDeniedException"),
        };
        using (var catalogHttp = new AwsHttp(new FakeAws(request => Catalog(request, true))))
        {
            var catalog = await new BedrockClient(catalogHttp).CatalogAsync("us-east-1", roleCredentials, CancellationToken.None);
            Assert(catalog.Models.SequenceEqual(["us.amazon.ergo-1.0", "amazon.nova-pro-v1:0", "global.anthropic.claude-sonnet-5-v1:0", "us.anthropic.claude-sonnet-5-v1:0"])
                   && catalog.InferenceProfiles.Count == 3 && catalog.Preferred() == "global.anthropic.claude-sonnet-5-v1:0",
                "the catalog leaves out speech and image-only models, offers profile-only models through their profiles, and prefers Claude Sonnet");
        }
        using (var noProfilesHttp = new AwsHttp(new FakeAws(request => Catalog(request, false))))
        {
            var catalog = await new BedrockClient(noProfilesHttp).CatalogAsync("us-east-1", roleCredentials, CancellationToken.None);
            Assert(catalog.Models.SequenceEqual(["amazon.nova-pro-v1:0"]) && catalog.InferenceProfiles.Count == 0,
                "a role that may not list inference profiles still sees the foundation models");
        }

        // Converse needs alternating turns that start with the person.
        var turnsAt = DateTimeOffset.Parse("2026-12-06T01:00:00Z");
        var conversation = Guid.NewGuid();
        AiConversationMessage Turn(string role, string body, string provider = "Bedrock") =>
            new(Guid.NewGuid(), conversation, role, body, turnsAt, provider, "m");
        var turns = BedrockClient.Turns([Turn("assistant", "orphan"), Turn("user", "q1"), Turn("assistant", "a1"),
            Turn("user", "q2 unanswered"), Turn("user", "q3"), Turn("assistant", "a3"), Turn("user", "ollama q", "Ollama"), Turn("user", "last unanswered")]);
        Assert(turns.Select(turn => turn.Role + ":" + turn.Text).SequenceEqual(["user:q1", "assistant:a1", "user:q3", "assistant:a3"]),
            "only complete question and answer pairs from Bedrock are replayed, alternating and starting with the person");

        // AWS CLI profiles: only the four non-secret values, both layouts.
        var cliProfiles = AwsCliConfig.Profiles("""
            [default]
            region = us-east-1

            [sso-session corp]
            sso_start_url = https://d-1234567890.awsapps.com/start
            sso_region = ap-northeast-1
            sso_registration_scopes = sso:account:access

            [profile bedrock]
            sso_session = corp
            sso_account_id = 123456789012
            sso_role_name = BedrockUser
            region = us-west-2

            [profile legacy]
            sso_start_url = https://legacy.awsapps.com/start
            sso_region = us-east-1
            sso_account_id = 210987654321
            sso_role_name = ReadOnly
            s3 =
              max_concurrent_requests = 20

            [profile keys]
            aws_access_key_id = AKIDEXAMPLE

            [profile missing]
            sso_session = nowhere
            sso_account_id = 123456789012
            sso_role_name = X

            [profile plain]
            sso_start_url = http://d-1234567890.awsapps.com/start
            sso_region = us-east-1
            sso_account_id = 123456789012
            sso_role_name = X
            """);
        Assert(cliProfiles.Select(profile => $"{profile.Name}|{profile.StartUrl}|{profile.SsoRegion}|{profile.AccountId}|{profile.RoleName}").SequenceEqual([
                "bedrock|https://d-1234567890.awsapps.com/start|ap-northeast-1|123456789012|BedrockUser",
                "legacy|https://legacy.awsapps.com/start|us-east-1|210987654321|ReadOnly"]),
            "sso-session and legacy profiles are read; key-only, incomplete and http profiles are skipped");
        Assert(AwsCliConfig.Profiles(new byte[AwsCliConfig.MaximumBytes + 1]).Count == 0 && AwsCliConfig.Profiles([0xFF, 0xFE, 0x00]).Count == 0,
            "an oversized or binary file yields no profiles");
    }

    private static void Assert(bool condition, string message)
    {
        if (!condition) throw new InvalidOperationException($"FAILED: {message}");
    }
}
sealed class MemorySignInStore : IAwsSignInStore
{
    public string? Value { get; private set; }
    public string? Load() => Value;
    public void Save(string value) => Value = value;
    public void Delete() => Value = null;
}

/// Answers each request with (status, body) or (status, body, x-amzn-ErrorType).
sealed class FakeAws : HttpMessageHandler
{
    private readonly Func<HttpRequestMessage, (int Status, string Body, string? Type)> reply;
    public FakeAws(Func<HttpRequestMessage, (int, string, string?)> reply) => this.reply = request => reply(request);
    public FakeAws(Func<HttpRequestMessage, (int, string)> reply) => this.reply = request => { var (status, body) = reply(request); return (status, body, null); };
    protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
    {
        if (request.RequestUri!.Scheme != "https") throw new InvalidOperationException("AWS is only asked over https");
        var (status, body, type) = reply(request);
        var response = new HttpResponseMessage((HttpStatusCode)status) { Content = new StringContent(body, Encoding.UTF8, "application/json") };
        if (type is not null) response.Headers.TryAddWithoutValidation("x-amzn-ErrorType", type);
        return Task.FromResult(response);
    }
}
