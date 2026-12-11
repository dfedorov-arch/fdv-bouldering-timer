using System.Diagnostics;
using System.Reflection;
using System.Text;
using Avalonia;
using Avalonia.Controls;
using Avalonia.Controls.Primitives;
using Avalonia.Headless;
using Avalonia.Interactivity;
using Avalonia.Threading;
using Avalonia.VisualTree;
using FdvBoulderingTimer.Launcher;
using LauncherLanguage = FdvBoulderingTimerLauncher.LauncherLanguage;

internal static class UnixLauncherHarness
{
    private static object? Field(object instance, string name) => instance.GetType().GetField(name, BindingFlags.Instance | BindingFlags.NonPublic)!.GetValue(instance);
    private static void Set(object instance, string name, object? value) => instance.GetType().GetField(name, BindingFlags.Instance | BindingFlags.NonPublic)!.SetValue(instance, value);
    private static object? Call(object instance, string name, params object[] args) => instance.GetType().GetMethod(name, BindingFlags.Instance | BindingFlags.NonPublic)!.Invoke(instance, args);
    private static void Check(bool value, string message) { if (!value) throw new Exception(message); }
    private static void Pump(Func<bool> done)
    {
        var until = DateTime.UtcNow.AddSeconds(12);
        do { Dispatcher.UIThread.RunJobs(); if (done()) return; Thread.Sleep(5); } while (DateTime.UtcNow < until);
        throw new Exception("UI operation timed out");
    }
    [STAThread]
    private static int Main(string[] args)
    {
        try
        {
            if (args[0] == "command-child") return LauncherProcessChecks.Child(args);
            if (args[0] == "process-tests") return LauncherProcessChecks.Run(Environment.ProcessPath!, args[1]);
            if (args[0] == "startup")
            {
                AppBuilder.Configure<LauncherApp>().UseHeadless(new AvaloniaHeadlessPlatformOptions()).SetupWithoutStarting();
                SynchronizationContext.SetSynchronizationContext(new AvaloniaSynchronizationContext());
                LauncherWindow? current = null;
                return LauncherProcessChecks.StartupUi(args[1], args[2],
                    root => current = new LauncherWindow(root, false, () => { }),
                    window => ((LauncherWindow)window).Show(), window => ((LauncherWindow)window).Close(),
                    () =>
                    {
                        Dispatcher.UIThread.RunJobs();
                        // Headless has no desktop timer loop; exercise the production tick handlers.
                        if (current != null && !(bool)Field(current, "_allowClose")!)
                        {
                            Call(current, "CheckStartupPreparation", null!, EventArgs.Empty);
                            if (!(bool)Field(current, "_startupInProgress")! && !(bool)Field(current, "_ready")! && Field(current, "_serverProcess") != null)
                                Call(current, "CheckServerReady", null!, EventArgs.Empty);
                        }
                        Dispatcher.UIThread.RunJobs();
                    });
            }
            if (args[0] == "instance")
            {
                using var instance = new LauncherInstance(() => { Console.WriteLine("reopened"); Console.Out.Flush(); }, args[1]);
                if (instance.IsOwner) { Console.WriteLine("owner"); Console.Out.Flush(); Console.ReadLine(); }
                else { Check(instance.ReopenExisting(), "Existing instance could not be reopened"); Console.WriteLine("existing"); }
                return 0;
            }
            if (args[0] == "language-path") { Console.WriteLine(LauncherLanguage.PreferencePath); return 0; }
            if (args[0] == "send-pin")
            {
                using var client = new HttpClient(new SocketsHttpHandler { UseProxy = false, AllowAutoRedirect = false }) { Timeout = TimeSpan.FromSeconds(7) };
                LauncherLanguageCommand.SendPinAsync(client, int.Parse(args[1]), args[2], args[3], CancellationToken.None).GetAwaiter().GetResult();
                return 0;
            }
            if (args[0] == "send-language")
            {
                using var client = new HttpClient(new SocketsHttpHandler { UseProxy = false, AllowAutoRedirect = false }) { Timeout = TimeSpan.FromSeconds(7) };
                LauncherLanguageCommand.SendAsync(client, int.Parse(args[1]), args[2], args[3], CancellationToken.None).GetAwaiter().GetResult();
                return 0;
            }
            if (args[0] == "settings")
            {
                Directory.CreateDirectory(args[1]);
                AppBuilder.Configure<LauncherApp>().UseHeadless(new AvaloniaHeadlessPlatformOptions()).SetupWithoutStarting();
                var path = Path.Combine(args[1], "params.txt");
                var sample = "# comment\r\nhttp_port =8008\r\nsound=true\r\nlanguage=ru\r\ncustom_key=untouched=1\r\nhttp_port=8008\r\nfinal_rest_rotations=5\r\n";
                File.WriteAllText(path, sample, new UTF8Encoding(true));
                foreach (var russian in new[] { true, false })
                {
                    LauncherLanguage.Russian = russian;
                    var starts = 0;
                    var owner = new LauncherWindow(args[1], false, () => starts++);
                    owner.Show(); Dispatcher.UIThread.RunJobs();
                    foreach (var scenario in new[] { 0, 1, 2 })
                    {
                        var beforeNoop = File.ReadAllBytes(path);
                        File.SetLastWriteTimeUtc(path, new DateTime(2000, 1, 1));
                        var stamp = File.GetLastWriteTimeUtc(path);
                        var noopTask = (Task)Call(owner, "EditParameters")!; Dispatcher.UIThread.RunJobs();
                        var noop = (ParametersDialog)Field(owner, "_settingsDialog")!;
                        var value = noop.GetVisualDescendants().OfType<TextBox>().Single(x => x.Name == "param_http_port");
                        var original = value.Text;
                        if (scenario == 1) { value.Text = "19000"; value.Text = original; }
                        if (scenario == 2) value.Text = " " + original + " ";
                        noop.GetVisualDescendants().OfType<Button>().Single(x => x.Name == "saveParameters").RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
                        Pump(() => noopTask.IsCompleted);
                        Check(!noop.IsVisible && !noop.RestartRequested && starts == 1, "Unchanged settings close without question or restart");
                        Check(File.GetLastWriteTimeUtc(path) == stamp && File.ReadAllBytes(path).SequenceEqual(beforeNoop), "No-op preserves bytes and timestamp");
                    }
                    var task = (Task)Call(owner, "EditParameters")!; Dispatcher.UIThread.RunJobs();
                    var dialog = (ParametersDialog)Field(owner, "_settingsDialog")!;
                    var input = dialog.GetVisualDescendants().OfType<TextBox>().Single(x => x.Name == "param_http_port");
                    Check(!dialog.GetVisualDescendants().OfType<Control>().Any(x => x.Name == "param_final_rest_rotations"), "Automatic Final rest is not editable");
                    var beforeInvalid = File.ReadAllText(path);
                    input.Text = "not-a-port";
                    dialog.GetVisualDescendants().OfType<Button>().Single(x => x.Name == "saveParameters").RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
                    Check(File.ReadAllText(path) == beforeInvalid, "Invalid value must not write file");
                    input.Text = russian ? "18088" : "18089";
                    dialog.GetVisualDescendants().OfType<Button>().Single(x => x.Name == "saveParameters").RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
                    Check(File.ReadAllText(path).Contains("http_port =" + input.Text + "\r\n"), "File saved before asking for restart");
                    Check(File.ReadAllText(path).Contains("custom_key=untouched=1\r\n"), "Unknown keys and CRLF preserved");
                    Check(File.ReadAllBytes(path)[0] == 239, "UTF8 BOM preserved");
                    Check(File.ReadAllText(path).Contains("final_rest_rotations=5\r\n"), "Legacy rest value is retained in the file");
                    Check(!dialog.RestartRequested && starts == 1, "Saving must not restart");
                    Check(dialog.GetVisualDescendants().OfType<TextBlock>().Any(x => x.Text == FdvBoulderingTimerLauncher.LauncherParameters.SavedMessage), "Restart question shown");
                    dialog.GetVisualDescendants().OfType<Button>().Single(x => x.Name == "restartNo").RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
                    Pump(() => task.IsCompleted);
                    Check(!dialog.RestartRequested && starts == 1, "No does not start server");
                    var beforeCancel = File.ReadAllBytes(path);
                    var cancel = new ParametersDialog(args[1]); cancel.Show(owner); cancel.Close();
                    Check(File.ReadAllBytes(path).SequenceEqual(beforeCancel), "Cancel must preserve exact file bytes");
                    var yes = new ParametersDialog(args[1]); yes.Show(owner); Dispatcher.UIThread.RunJobs();
                    yes.GetVisualDescendants().OfType<TextBox>().Single(x => x.Name == "param_http_port").Text = "18091";
                    yes.GetVisualDescendants().OfType<Button>().Single(x => x.Name == "saveParameters").RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
                    yes.GetVisualDescendants().OfType<Button>().Single(x => x.Name == "restartYes").RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
                    Check(yes.RestartRequested, "Yes requests existing launcher restart");
                    owner.PrepareExit(); owner.Close();
                }
                var missingParameterBytes = File.ReadAllBytes(path);
                File.WriteAllText(path, "http_port=8008\r\n# Old configuration\r\n");
                var olderModel = FdvBoulderingTimerLauncher.LauncherParameters.Load(args[1]);
                var leadingZero = olderModel.Entries.Single(x => x.Key == "timer_hide_leading_zero_with_lists");
                Check(leadingZero.Value == "true" && leadingZero.Choices.SequenceEqual(new[] { "false", "true" }), "New parameter is editable in older configurations");
                Check(!olderModel.Save(), "Unchanged new default preserves older file");
                leadingZero.Value = "false";
                Check(olderModel.Save() && File.ReadAllText(path).EndsWith("timer_hide_leading_zero_with_lists=false\r\n"), "Changed new parameter is appended to older file");
                File.WriteAllBytes(path, missingParameterBytes);
                var model = FdvBoulderingTimerLauncher.LauncherParameters.Load(args[1]);
                model.Entries.Single(x => x.Key == "http_port").Value = "18090";
                File.AppendAllText(path, "# external edit\r\n");
                bool conflict = false;
                try { model.Save(); } catch (IOException) { conflict = true; }
                Check(conflict && File.ReadAllText(path).EndsWith("# external edit\r\n"), "External changes must not be overwritten");
                Console.WriteLine("Settings RU/EN, validation, preservation, save, Yes/No, cancel and external-edit conflict OK");
                return 0;
            }
            if (args[0] == "peer-status")
            {
                Directory.CreateDirectory(args[1]);
                AppBuilder.Configure<LauncherApp>().UseHeadless(new AvaloniaHeadlessPlatformOptions()).SetupWithoutStarting();
                var starts = 0;
                var form = new LauncherWindow(args[1], false, () => starts++);
                form.Show(); Dispatcher.UIThread.RunJobs();
                try
                {
                    Set(form, "_ready", true);
                    var generation = Field(form, "_probeGeneration");
                    var status = (TextBlock)Field(form, "_status")!;
                    const string peer = "http://192.168.1.10:8008";
                    foreach (var russian in new[] { true, false })
                    {
                        LauncherLanguage.Russian = russian;
                        Call(form, "AdoptServerRole", (object)new[] { "primary", peer, "true" });
                        Check(status.Text!.Contains(russian ? "подключён резервный сервер" : "connected standby server"), "Healthy peer text");
                        Call(form, "AdoptServerRole", (object)new[] { "primary", peer, "false" });
                        Check(status.Text!.Contains(russian ? "резервный сервер «" + peer + "» недоступен" : "standby server " + peer + " is unavailable"), "Missing standby text and URL");
                        Check(((Avalonia.Media.ISolidColorBrush)status.Foreground!).Color == Avalonia.Media.Color.FromRgb(255, 200, 87), "Missing peer warning color");
                        Check(((TrayIcon)Field(form, "_tray")!).ToolTipText!.Contains(status.Text), "Tray reports same peer state");
                        Call(form, "AdoptServerRole", (object)new[] { "primary", peer, "true" });
                        Check(!status.Text!.Contains(russian ? "недоступен" : "unavailable"), "Recovery removes warning");
                        Check(((Avalonia.Media.ISolidColorBrush)status.Foreground!).Color == Avalonia.Media.Color.FromRgb(87, 211, 140), "Recovery restores healthy color");
                        Call(form, "AdoptServerRole", (object)new[] { "secondary", peer, "false" });
                        Check(status.Text!.Contains(russian ? "основной сервер «" + peer + "» недоступен" : "primary server " + peer + " is unavailable"), "Standby reports unavailable primary");
                        Call(form, "AdoptServerRole", (object)new[] { "primary", peer });
                        Check(status.Text!.Contains(russian ? "настроен резервный сервер" : "configured standby server"), "Older server metadata does not claim connectivity");
                        Call(form, "AdoptServerRole", (object)Array.Empty<string>());
                        Check(status.Text == LauncherLanguage.Text("Server is running"), "Removing pairing clears peer text");
                    }
                    Check(starts == 1 && (bool)Field(form, "_ready")! && Equals(generation, Field(form, "_probeGeneration")), "Status updates preserve startup/readiness/probe generation");
                    Check(Field(form, "_serverProcess") == null && !((DispatcherTimer)Field(form, "_healthTimer")!).IsEnabled
                        && !((DispatcherTimer)Field(form, "_restartTimer")!).IsEnabled, "Status updates do not start processes or timers");
                    Console.WriteLine("Peer status RU/EN: connected, unavailable, recovered, old metadata, unpaired; launcher lifecycle unchanged.");
                }
                finally { form.PrepareExit(); form.Close(); }
                return 0;
            }
            if (args[0] == "render" || args[0] == "render-settings")
            {
                Directory.CreateDirectory(args[1]); LauncherLanguage.Russian = args[3] == "ru";
                AppBuilder.Configure<LauncherApp>().UseHeadless(new AvaloniaHeadlessPlatformOptions { UseHeadlessDrawing = false }).UseSkia().SetupWithoutStarting();
                var form = new LauncherWindow(args[1], false);
                if (args.Length > 4 && args[4] == "min") { form.Width = form.MinWidth; form.Height = form.MinHeight; }
                form.Show();
                try
                {
                    ((TextBlock)Field(form, "_buildLabel")!).Text = "(454)";
                    Call(form, "SetStatusText", "Server is running");
                    ((TextBlock)Field(form, "_status")!).Foreground = new Avalonia.Media.SolidColorBrush(Avalonia.Media.Color.FromRgb(87, 211, 140));
                    ((Button)Field(form, "_openButton")!).IsEnabled = true;
                    ((TextBox)Field(form, "_log")!).Text = LauncherLanguage.Text("Server is ready.");
                    var addresses = (ListBox)Field(form, "_addresses")!; addresses.Items.Clear();
                    addresses.Items.Add(new TimerAddress { Label = LauncherLanguage.Text("Local HTTP"), Url = "http://127.0.0.1:8008/" });
                    addresses.Items.Add(new TimerAddress { Label = "Wi-Fi HTTP", Url = "http://192.168.1.10:8008/" }); addresses.SelectedIndex = 0;
                    Dispatcher.UIThread.RunJobs();
                    var actions = new[] { "_openButton", "_copyButton", "_pinButton", "_restartButton", "_stopButton" }
                        .Select(name => (Button)Field(form, name)!).ToArray();
                    for (var index = 0; index < actions.Length; index++)
                    {
                        Check(Math.Abs(actions[index].Bounds.Y - actions[0].Bounds.Y) < 0.1,
                            "All timer actions must stay aligned in the first row: " + actions[index].Content);
                        Check(Math.Abs(actions[index].Bounds.Height - actions[0].Bounds.Height) < 0.1,
                            "Timer action heights must match: " + actions[index].Content);
                        if (index > 0) Check(Math.Abs(actions[index].Bounds.X - actions[index - 1].Bounds.Right - 8) < 0.1,
                            "Timer action spacing must be consistent: " + actions[index].Content);
                    }
                    var settings = new[] { "_certificateButton", "_updateButton", "_projectButton" }
                        .Select(name => (Button)Field(form, name)!).ToArray();
                    for (var index = 1; index < settings.Length; index++)
                    {
                        Check(Math.Abs(settings[index].Bounds.Y - settings[0].Bounds.Y) < 0.1
                            && Math.Abs(settings[index].Bounds.Height - settings[0].Bounds.Height) < 0.1,
                            "Settings buttons must align");
                        Check(Math.Abs(settings[index].Bounds.X - settings[index - 1].Bounds.Right - 8) < 0.1,
                            "Settings button spacing must be consistent");
                    }
                    Console.WriteLine("Aligned action/settings rows: " + args[3] + (args.Length > 4 ? " minimum" : " default"));
                    ParametersDialog? settingsPreview = null;
                    if (args[0] == "render-settings")
                    {
                        settingsPreview = new ParametersDialog(args[1]); settingsPreview.Show(form); Dispatcher.UIThread.RunJobs();
                    }
                    using var frame = (settingsPreview ?? (Window)form).CaptureRenderedFrame() ?? throw new Exception("No rendered frame"); frame.Save(args[2]); settingsPreview?.Close();
                    foreach (var name in new[] { "_settingsButton", "_languageButton", "_openButton", "_copyButton", "_restartButton", "_stopButton", "_certificateButton", "_pinButton", "_hint" })
                    {
                        var control = (Control)Field(form, name)!; var point = control.TranslatePoint(new Point(0, 0), form)!.Value;
                        Check(point.X >= 0 && point.Y >= 0 && point.X + control.Bounds.Width <= form.ClientSize.Width + 1 && point.Y + control.Bounds.Height <= form.ClientSize.Height + 1,
                            "Control must fit the window: " + name);
                    }
                }
                finally { form.PrepareExit(); form.Close(); }
                return 0;
            }
            if (args[0] != "ui") throw new ArgumentException("Unknown mode");
            var root = args[1]; Directory.CreateDirectory(root);
            File.WriteAllText(Path.Combine(root, "params.txt"), "http_port=" + args[2] + "\nhttps_port=65432\n");
            var preference = Path.Combine(root, "launcher-language.txt");
            LauncherLanguage.Load(preference); Check(LauncherLanguage.Russian, "Missing preference defaults to RU");
            AppBuilder.Configure<LauncherApp>().UseHeadless(new AvaloniaHeadlessPlatformOptions()).SetupWithoutStarting();
            SynchronizationContext.SetSynchronizationContext(new AvaloniaSynchronizationContext());
            var initialStarts = 0;
            var window = new LauncherWindow(root, false, () => initialStarts++); window.Show(); Dispatcher.UIThread.RunJobs();
            Check(initialStarts == 1, "First show must invoke the startup action once");
            try
            {
                var fakeProcess = new Process(); // Correlation identity only: never points at or kills a real server.
                Set(window, "_ready", true); Set(window, "_serverProcess", fakeProcess); Set(window, "_launcherLanguageToken", args[3]);
                // A restored RU server must not be overwritten by a stale EN launcher preference.
                LauncherLanguage.Russian = false; Call(window, "ApplyLanguage");
                Set(window, "_ready", false); Set(window, "_openBrowserAfterStart", false);
                Call(window, "CheckServerReady", null!, EventArgs.Empty);
                Pump(() => (bool)Field(window, "_ready")! && !(bool)Field(window, "_startupCheckInProgress")!);
                ((DispatcherTimer)Field(window, "_healthTimer")!).Stop();
                Check(LauncherLanguage.Russian && Field(window, "_pendingServerLanguage") == null
                    && !(bool)Field(window, "_languageSyncBusy")!, "Readiness adopts restored server language without POST");
                Call(window, "SetStatusText", "Server is running");
                var generation = Field(window, "_probeGeneration");
                var addresses = (ListBox)Field(window, "_addresses")!;
                addresses.SelectedIndex = Math.Min(1, addresses.Items.Count - 1);
                var selected = ((TimerAddress)addresses.SelectedItem!).Url;
                var language = (Button)Field(window, "_languageButton")!;
                Check((string)language.Content! == "EN", "RU UI offers EN");
                Check((string)((Button)Field(window, "_openButton")!).Content! == "Открыть таймер", "RU buttons");
                foreach (var desired in new[] { "en", "ru" })
                {
                    language.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
                    Pump(() => !(bool)Field(window, "_languageSyncBusy")!);
                    Check(File.ReadAllText(preference, Encoding.UTF8).Trim() == desired, "Preference must be saved");
                    Check(Equals(Field(window, "_probeGeneration"), generation), "Language must not invalidate health probes");
                    Check(ReferenceEquals(Field(window, "_serverProcess"), fakeProcess), "Language must not restart child");
                    Check((bool)Field(window, "_ready")!, "Language must not reset readiness");
                    Check(((TimerAddress)addresses.SelectedItem!).Url == selected, "Selected URL must survive translation");
                    var dialog = new HttpsCertificateDialog(root); dialog.Show(); Dispatcher.UIThread.RunJobs();
                    try
                    {
                        Check(dialog.Title == (desired == "ru" ? "HTTPS-сертификат" : "HTTPS certificate"), "Certificate title language");
                        Check((string)((Button)Field(dialog, "_create")!).Content! == (desired == "ru" ? "Создать сертификат" : "Create certificate"), "Certificate button language");
                        var status = ((TextBlock)Field(dialog, "_status")!).Text!;
                        Check(status.Contains(desired == "ru" ? "Сервер продолжит" : "The server keeps"), "Certificate explanation language");
                    }
                    finally { dialog.Close(); }
                }
                // Consume the same headers-only path as the periodic health check.
                LauncherLanguage.Russian = false;
                string[]? observed = null;
                var probe = (Task<bool>)Call(window, "CanReach", "http://127.0.0.1:" + args[2] + "/api/state",
                    CancellationToken.None, null!, (Action<string[]>)(value => observed = value), null!)!;
                Pump(() => probe.IsCompleted);
                Check(probe.GetAwaiter().GetResult() && LauncherLanguage.ValidServerLanguage(observed!), "Actual health metadata");
                var intent = (long)Field(window, "_languageIntentRevision")!;
                Call(window, "AdoptServerLanguage", observed!, intent);
                Check(LauncherLanguage.Russian && File.ReadAllText(preference).Trim() == "ru", "Server language is adopted and saved");
                Check(Field(window, "_pendingServerLanguage") == null && !(bool)Field(window, "_languageSyncBusy")!, "Adoption must not POST back");
                var english = new[] { "en", Guid.NewGuid().ToString(), "0" };
                Call(window, "AdoptServerLanguage", english, intent - 1);
                Check(LauncherLanguage.Russian, "Reject a response spanning a local choice");
                Set(window, "_languageSyncBusy", true); Call(window, "AdoptServerLanguage", english, intent);
                Check(LauncherLanguage.Russian, "In-flight local command wins over health"); Set(window, "_languageSyncBusy", false);
                Set(window, "_pendingServerLanguage", "ru"); Call(window, "AdoptServerLanguage", english, intent);
                Check(LauncherLanguage.Russian, "Queued local choice wins over health"); Set(window, "_pendingServerLanguage", null);
                var activeDialog = new HttpsCertificateDialog(root); Set(window, "_certificateDialog", activeDialog);
                Call(window, "AdoptServerLanguage", english, intent);
                Check(LauncherLanguage.Russian, "An open certificate dialog keeps a stable language");
                Set(window, "_certificateDialog", null); activeDialog.Close();
                foreach (var invalid in new[] { new[] { "en", "bad-instance", "1" }, new[] { "en", english[1], "-1" }, new[] { "xx", english[1], "1" } })
                { Call(window, "AdoptServerLanguage", invalid, intent); Check(LauncherLanguage.Russian, "Ignore invalid metadata"); }
                window.Close(); Dispatcher.UIThread.RunJobs();
                Call(window, "AdoptServerLanguage", english, intent);
                Check(!LauncherLanguage.Russian, "Hidden launcher follows restarted server with lower version");
                Check(Equals(Field(window, "_probeGeneration"), generation) && ReferenceEquals(Field(window, "_serverProcess"), fakeProcess), "Adoption preserves child and probes");
                Call(window, "AdoptServerLanguage", observed!, intent);
                Check(!window.IsVisible && !(bool)Field(window, "_allowClose")!, "Close hides instead of exiting");
                Check((bool)Field(window, "_ready")! && Equals(Field(window, "_probeGeneration"), generation), "Close preserves running server/probes");
                window.ShowLauncher(); Dispatcher.UIThread.RunJobs(); Check(window.IsVisible, "Reopen restores window");
                Check(initialStarts == 1, "Reopening must never invoke the startup action again");
                for (var repeat = 0; repeat < 3; repeat++) { window.Close(); window.ShowLauncher(); Dispatcher.UIThread.RunJobs(); }
                Check(initialStarts == 1 && ReferenceEquals(Field(window, "_serverProcess"), fakeProcess)
                    && Equals(Field(window, "_probeGeneration"), generation), "Repeated hide/show preserves startup count, child and probes");
                for (var repeat = 0; repeat < 3; repeat++)
                {
                    window.ReopenFromDock(); Dispatcher.UIThread.RunJobs();
                    Check(window.IsVisible && window.WindowState == WindowState.Minimized, "Dock re-click minimizes an open window");
                    window.ReopenFromDock(); Dispatcher.UIThread.RunJobs();
                    Check(window.IsVisible && window.WindowState == WindowState.Normal, "Dock restores a minimized window");
                }
                window.Close(); window.ReopenFromDock(); Dispatcher.UIThread.RunJobs();
                Check(window.IsVisible && window.WindowState == WindowState.Normal, "Dock restores a hidden window");
                var dockDialog = new HttpsCertificateDialog(root); dockDialog.Show();
                Set(window, "_certificateDialog", dockDialog);
                try
                {
                    window.ReopenFromDock(); Dispatcher.UIThread.RunJobs();
                    Check(window.IsVisible && window.WindowState == WindowState.Normal && dockDialog.IsVisible,
                        "Dock keeps the certificate dialog and its owner reachable");
                }
                finally { Set(window, "_certificateDialog", null); dockDialog.Close(); }
                Check(initialStarts == 1 && ReferenceEquals(Field(window, "_serverProcess"), fakeProcess)
                    && Equals(Field(window, "_probeGeneration"), generation) && (bool)Field(window, "_ready")!,
                    "Dock toggles must preserve the server, readiness, probes and one-time startup");
                window.WindowState = WindowState.Minimized; window.ShowLauncher(); Dispatcher.UIThread.RunJobs();
                Check(window.IsVisible && window.WindowState == WindowState.Normal, "Menu/IPC show still restores without toggling");
                window.ShowLauncher(); Dispatcher.UIThread.RunJobs();
                Check(window.WindowState == WindowState.Normal, "Repeated explicit show never minimizes");
                var tray = (TrayIcon)Field(window, "_tray")!;
                Check(tray.IsVisible, "Tray must remain available while running");
                Check(tray.Menu!.Items.OfType<NativeMenuItem>().Any(item => (string?)item.Header == "Стоп и выход"), "Tray exit translated");
                window.PrepareExit(); Check(!tray.IsVisible && (bool)Field(window, "_allowClose")!, "Explicit Exit retires tray and stops lifecycle");
                window.Hide(); window.ReopenFromDock(); Dispatcher.UIThread.RunJobs();
                Check(!window.IsVisible, "Dock cannot reopen a launcher that is exiting");
                File.WriteAllText(preference, "invalid"); LauncherLanguage.Load(preference); Check(LauncherLanguage.Russian, "Invalid preference defaults to RU");
                LauncherLanguage.Russian = false; Check(LauncherLanguage.Save(preference), "Can save EN"); LauncherLanguage.Russian = true;
                LauncherLanguage.Load(preference); Check(!LauncherLanguage.Russian, "Saved EN survives relaunch");
                Console.WriteLine("RU/EN, certificate labels, preference, selected URL, child identity, probes, hide/reopen, Dock minimize/restore and explicit exit: OK");
            }
            finally { window.PrepareExit(); window.Close(); Dispatcher.UIThread.RunJobs(); }
            return 0;
        }
        catch (Exception error) { Console.Error.WriteLine(error); return 1; }
    }
}
