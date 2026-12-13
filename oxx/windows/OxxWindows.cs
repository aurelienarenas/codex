using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Reflection;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

[assembly: AssemblyTitle("OXX")]
[assembly: AssemblyDescription("Client Windows pour une instance OXX")]
[assembly: AssemblyProduct("OXX")]
[assembly: AssemblyVersion("0.1.0.0")]

namespace Oxx.Windows
{
    public static class Destination
    {
        public static Uri Lire(string saisie)
        {
            Uri uri;
            if (!Uri.TryCreate(saisie == null ? "" : saisie.Trim(), UriKind.Absolute, out uri) ||
                !uri.IsWellFormedOriginalString() || uri.Host.Length == 0 || uri.Port <= 0 ||
                uri.UserInfo.Length != 0 || uri.Query.Length != 0 || uri.Fragment.Length != 0)
                return null;
            if (uri.Scheme == Uri.UriSchemeHttps) return uri;
            return uri.Scheme == Uri.UriSchemeHttp && uri.Host == "127.0.0.1" ? uri : null;
        }

        public static bool MemeOrigine(Uri destination, string adresse)
        {
            Uri uri;
            return destination != null && Uri.TryCreate(adresse, UriKind.Absolute, out uri) &&
                uri.UserInfo.Length == 0 && destination.Scheme == uri.Scheme &&
                destination.Port == uri.Port &&
                string.Equals(destination.IdnHost, uri.IdnHost, StringComparison.OrdinalIgnoreCase);
        }
    }

    internal sealed class Fenetre : Form
    {
        private readonly TextBox adresse = new TextBox();
        private readonly Button ouvrir = new Button();
        private readonly Button actualiser = new Button();
        private readonly Label etat = new Label();
        private readonly WebView2 web = new WebView2();
        private readonly string profil;
        private Uri destination;
        private int processusRendu;

        public Fenetre(string profil, string[] arguments)
        {
            this.profil = profil;
            Text = "OXX";
            Font = new Font("Segoe UI", 10);
            AutoScaleMode = AutoScaleMode.Dpi;
            MinimumSize = new Size(440, 350);
            ClientSize = new Size(1120, 800);
            StartPosition = FormStartPosition.CenterScreen;
            BackColor = Color.FromArgb(247, 246, 241);

            var conteneur = new TableLayoutPanel { Dock = DockStyle.Fill, ColumnCount = 1, RowCount = 3 };
            conteneur.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            conteneur.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            conteneur.RowStyles.Add(new RowStyle(SizeType.Percent, 100));
            var barre = new TableLayoutPanel { Dock = DockStyle.Fill, ColumnCount = 4, AutoSize = true,
                Padding = new Padding(12, 8, 12, 4), BackColor = Color.FromArgb(238, 238, 231) };
            barre.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
            barre.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
            barre.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
            barre.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
            barre.Controls.Add(new Label { Text = "&Adresse OXX", AutoSize = true, Anchor = AnchorStyles.Left }, 0, 0);
            adresse.AccessibleName = "Adresse OXX";
            adresse.Dock = DockStyle.Fill;
            adresse.MaxLength = 2048;
            ouvrir.Text = "&Ouvrir";
            ouvrir.AutoSize = true;
            actualiser.Text = "Ac&tualiser";
            actualiser.AutoSize = true;
            actualiser.Enabled = false;
            barre.Controls.Add(adresse, 1, 0);
            barre.Controls.Add(ouvrir, 2, 0);
            barre.Controls.Add(actualiser, 3, 0);
            etat.Text = "Saisissez l’adresse IPv4 de la démonstration ou une adresse HTTPS.";
            etat.AutoSize = true;
            etat.Padding = new Padding(15, 3, 12, 7);
            etat.Dock = DockStyle.Fill;
            etat.AccessibleRole = AccessibleRole.StatusBar;
            web.Dock = DockStyle.Fill;
            web.AccessibleName = "Interface OXX";
            conteneur.Controls.Add(barre, 0, 0);
            conteneur.Controls.Add(etat, 0, 1);
            conteneur.Controls.Add(web, 0, 2);
            Controls.Add(conteneur);

            ouvrir.Click += delegate { Naviguer(); };
            actualiser.Click += delegate { if (web.CoreWebView2 != null) web.CoreWebView2.Reload(); };
            adresse.KeyDown += delegate(object sender, KeyEventArgs evenement)
            {
                if (evenement.KeyCode != Keys.Enter) return;
                evenement.SuppressKeyPress = true;
                if (ouvrir.Enabled) Naviguer();
            };
            Shown += delegate
            {
                adresse.Focus();
                if (arguments.Length == 0) return;
                if (arguments.Length != 1 || Destination.Lire(arguments[0]) == null)
                {
                    etat.Text = "Indiquez une seule adresse OXX valide.";
                    return;
                }
                adresse.Text = arguments[0];
                Naviguer();
            };
        }

        private async void Naviguer()
        {
            var choisie = Destination.Lire(adresse.Text);
            if (choisie == null)
            {
                etat.Text = "Adresse invalide. Utilisez http://127.0.0.1:port/ ou https://hôte/.";
                adresse.Focus();
                return;
            }
            ouvrir.Enabled = false;
            actualiser.Enabled = false;
            etat.Text = "Ouverture de l’interface…";
            try
            {
                if (web.CoreWebView2 == null)
                {
                    var options = new CoreWebView2EnvironmentOptions("--disable-background-networking");
                    var environnement = await CoreWebView2Environment.CreateAsync(null, profil, options);
                    if (IsDisposed) return;
                    var controle = environnement.CreateCoreWebView2ControllerOptions();
                    controle.IsInPrivateModeEnabled = true;
                    await web.EnsureCoreWebView2Async(environnement, controle);
                    if (IsDisposed) return;
                    processusRendu = checked((int)web.CoreWebView2.BrowserProcessId);
                    Configurer(environnement);
                }
                destination = choisie;
                adresse.Text = choisie.AbsoluteUri;
                web.CoreWebView2.Navigate(choisie.AbsoluteUri);
                actualiser.Enabled = true;
                web.Focus();
            }
            catch (Exception)
            {
                if (!IsDisposed) etat.Text = "Ouverture impossible. Vérifiez Microsoft Edge WebView2 Runtime.";
            }
            finally { if (!IsDisposed) ouvrir.Enabled = true; }
        }

        private void Configurer(CoreWebView2Environment environnement)
        {
            var coeur = web.CoreWebView2;
            var reglages = coeur.Settings;
            reglages.AreHostObjectsAllowed = false;
            reglages.IsWebMessageEnabled = false;
            reglages.AreDevToolsEnabled = false;
            reglages.IsPasswordAutosaveEnabled = false;
            reglages.IsGeneralAutofillEnabled = false;
            coeur.NavigationStarting += delegate(object sender, CoreWebView2NavigationStartingEventArgs evenement)
            {
                if (Destination.MemeOrigine(destination, evenement.Uri)) return;
                evenement.Cancel = true;
                etat.Text = "Navigation bloquée vers une autre origine.";
            };
            coeur.FrameNavigationStarting += delegate(object sender, CoreWebView2NavigationStartingEventArgs evenement)
            {
                evenement.Cancel = !Destination.MemeOrigine(destination, evenement.Uri);
            };
            coeur.NewWindowRequested += delegate(object sender, CoreWebView2NewWindowRequestedEventArgs evenement)
            {
                evenement.Handled = true;
            };
            coeur.LaunchingExternalUriScheme += delegate(object sender, CoreWebView2LaunchingExternalUriSchemeEventArgs evenement)
            {
                evenement.Cancel = true;
            };
            coeur.PermissionRequested += delegate(object sender, CoreWebView2PermissionRequestedEventArgs evenement)
            {
                evenement.State = CoreWebView2PermissionState.Deny;
            };
            coeur.DownloadStarting += delegate(object sender, CoreWebView2DownloadStartingEventArgs evenement)
            {
                evenement.Cancel = true;
                evenement.Handled = true;
            };
            coeur.AddWebResourceRequestedFilter("*", CoreWebView2WebResourceContext.All,
                CoreWebView2WebResourceRequestSourceKinds.All);
            coeur.WebResourceRequested += delegate(object sender, CoreWebView2WebResourceRequestedEventArgs evenement)
            {
                if (Destination.MemeOrigine(destination, evenement.Request.Uri)) return;
                evenement.Response = environnement.CreateWebResourceResponse(new MemoryStream(), 403, "Blocked",
                    "Content-Type: text/plain\r\nCache-Control: no-store\r\n");
            };
            coeur.NavigationCompleted += delegate(object sender, CoreWebView2NavigationCompletedEventArgs evenement)
            {
                if (evenement.IsSuccess && destination != null)
                    etat.Text = destination.Scheme == Uri.UriSchemeHttp
                        ? "Démonstration locale sur boucle IPv4" : "Instance HTTPS · " + destination.IdnHost;
                else if (evenement.WebErrorStatus != CoreWebView2WebErrorStatus.OperationCanceled)
                    etat.Text = "Connexion impossible. Vérifiez l’adresse et l’état du serveur.";
            };
        }

        public void NettoyerProfil()
        {
            if (processusRendu != 0)
            {
                try
                {
                    using (var processus = Process.GetProcessById(processusRendu)) processus.WaitForExit(2000);
                }
                catch (ArgumentException) { }
                catch (InvalidOperationException) { }
                catch (System.ComponentModel.Win32Exception) { }
            }
            try { if (Directory.Exists(profil)) Directory.Delete(profil, true); }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
        }
    }

    internal static class Programme
    {
        [STAThread]
        private static void Main(string[] args)
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            var profil = Path.Combine(Path.GetTempPath(), "OxxWebView2-" + Guid.NewGuid().ToString("N"));
            var fenetre = new Fenetre(profil, args);
            try { Application.Run(fenetre); }
            finally
            {
                fenetre.Dispose();
                fenetre.NettoyerProfil();
            }
        }
    }
}
