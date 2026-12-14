using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Reflection;
using System.Text.RegularExpressions;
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

        public static Uri LireOrigineAccess(string saisie)
        {
            if (saisie == null || !Regex.IsMatch(saisie, @"\Ahttps://[^/?#\s@%\\]+/?\z", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant))
                return null;
            var uri = Lire(saisie);
            if (uri == null || uri.IdnHost.EndsWith(".", StringComparison.Ordinal) || uri.AbsolutePath != "/")
                return null;
            return uri;
        }

        public static bool JetonAccessValide(string jeton)
        {
            return jeton != null && jeton.Length <= 8192 && Regex.IsMatch(jeton,
                @"\A[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\z");
        }

        public static bool ServiceIdValide(string id)
        {
            return id != null && id.Length <= 135 && Regex.IsMatch(id, @"\A[A-Za-z0-9]{16,128}\.access\z", RegexOptions.CultureInvariant);
        }

        public static bool ServiceSecretValide(string secret)
        {
            // Formats Cloudflare documentés : cfast_ + 48 alphanumériques, ou ancien 64 hexadécimaux.
            // La checksum du nouveau format est vérifiée par Cloudflare.
            return secret != null && secret.Length <= 64 && Regex.IsMatch(secret,
                @"\A(?:cfast_[A-Za-z0-9]{48}|[0-9A-Fa-f]{64})\z", RegexOptions.CultureInvariant);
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
        private const string EnteteAccess = "CF-Access-Token";
        private const string EnteteServiceId = "CF-Access-Client-Id";
        private const string EnteteServiceSecret = "CF-Access-Client-Secret";
        public const string OptionService = "--access-service-origine";
        private Uri destination;
        private Uri origineAccess;
        private string jetonAccess;
        private string serviceId;
        private string serviceSecret;
        private int processusRendu;

        public Fenetre(string profil, string[] arguments, string jetonInitial, string idInitial, string secretInitial)
        {
            this.profil = profil;
            var demandeHumain = arguments.Length != 0 && arguments[0] == "--access-origine";
            var demandeService = arguments.Length != 0 && arguments[0] == OptionService;
            var demandeAccess = demandeHumain || demandeService;
            if (demandeHumain && arguments.Length == 2 && Destination.JetonAccessValide(jetonInitial) &&
                idInitial == null && secretInitial == null)
            {
                origineAccess = Destination.LireOrigineAccess(arguments[1]);
                if (origineAccess != null) jetonAccess = jetonInitial;
            }
            // Mode agent exclusif : aucun jeton humain, les deux valeurs de service valides, HTTPS exact.
            if (demandeService && arguments.Length == 2 && jetonInitial == null &&
                Destination.ServiceIdValide(idInitial) && Destination.ServiceSecretValide(secretInitial))
            {
                origineAccess = Destination.LireOrigineAccess(arguments[1]);
                if (origineAccess != null) { serviceId = idInitial; serviceSecret = secretInitial; }
            }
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
                if (demandeAccess)
                {
                    if (origineAccess == null)
                    {
                        etat.Text = demandeService
                            ? "Le jeton de service exige une origine HTTPS explicite et deux valeurs valides, sans jeton utilisateur."
                            : "Access exige une origine HTTPS explicite et un jeton utilisateur valide.";
                        return;
                    }
                    adresse.Text = origineAccess.AbsoluteUri;
                    Naviguer();
                    return;
                }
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
                if (origineAccess != null && !Destination.MemeOrigine(origineAccess, choisie.AbsoluteUri))
                    OublierAccess();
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
                if (Destination.MemeOrigine(destination, evenement.Uri))
                {
                    OublierSiDeconnexionAccess(evenement.Uri);
                    return;
                }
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
                try
                {
                    var requete = evenement.Request;
                    var entetes = requete.Headers;
                    foreach (var nom in new[] { EnteteAccess, EnteteServiceId, EnteteServiceSecret })
                        if (entetes.Contains(nom)) entetes.RemoveHeader(nom);
                    if (Destination.MemeOrigine(destination, requete.Uri))
                    {
                        OublierSiDeconnexionAccess(requete.Uri);
                        if (Destination.MemeOrigine(origineAccess, requete.Uri) &&
                            new Uri(requete.Uri, UriKind.Absolute).Scheme == Uri.UriSchemeHttps)
                        {
                            if (jetonAccess != null) entetes.SetHeader(EnteteAccess, jetonAccess);
                            else if (serviceId != null && serviceSecret != null)
                            {
                                entetes.SetHeader(EnteteServiceId, serviceId);
                                entetes.SetHeader(EnteteServiceSecret, serviceSecret);
                            }
                        }
                        return;
                    }
                }
                catch (ArgumentException) { }
                catch (InvalidOperationException) { }
                catch (System.Runtime.InteropServices.COMException) { }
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

        private void OublierSiDeconnexionAccess(string adresse)
        {
            if (origineAccess != null && Destination.MemeOrigine(origineAccess, adresse) &&
                EstCheminDeconnexionAccess(new Uri(adresse, UriKind.Absolute).AbsolutePath))
                OublierAccess();
        }

        private static bool EstCheminDeconnexionAccess(string chemin)
        {
            // Équivalence stricte : casse ignorée, un seul slash terminal toléré, aucun préfixe.
            if (chemin.Length > 1 && chemin.EndsWith("/", StringComparison.Ordinal))
                chemin = chemin.Substring(0, chemin.Length - 1);
            return string.Equals(chemin, "/cdn-cgi/access/logout", StringComparison.OrdinalIgnoreCase);
        }

        private void OublierAccess()
        {
            jetonAccess = null;
            serviceId = null;
            serviceSecret = null;
            origineAccess = null;
        }

        protected override void OnFormClosed(FormClosedEventArgs evenement)
        {
            OublierAccess();
            base.OnFormClosed(evenement);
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
            const string variableAccess = "OXX_ACCESS_TOKEN";
            const string variableId = "OXX_ACCESS_CLIENT_ID";
            const string variableSecret = "OXX_ACCESS_CLIENT_SECRET";
            var modeAccess = args.Length == 2 && (args[0] == "--access-origine" || args[0] == Fenetre.OptionService);
            // Toutes les valeurs présentes sont lues puis effacées avant toute autre opération,
            // pour que la Fenetre refuse un mélange humain/service plutôt que de l'ignorer.
            var jetonAccess = modeAccess ? Environment.GetEnvironmentVariable(variableAccess) : null;
            var serviceId = modeAccess ? Environment.GetEnvironmentVariable(variableId) : null;
            var serviceSecret = modeAccess ? Environment.GetEnvironmentVariable(variableSecret) : null;
            foreach (var nom in new[] { variableAccess, variableId, variableSecret })
                Environment.SetEnvironmentVariable(nom, null, EnvironmentVariableTarget.Process);
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            var profil = Path.Combine(Path.GetTempPath(), "OxxWebView2-" + Guid.NewGuid().ToString("N"));
            var fenetre = new Fenetre(profil, args, jetonAccess, serviceId, serviceSecret);
            jetonAccess = serviceId = serviceSecret = null;
            try { Application.Run(fenetre); }
            finally
            {
                fenetre.Dispose();
                fenetre.NettoyerProfil();
            }
        }
    }
}
