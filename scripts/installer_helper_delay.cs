// Release check only: delays the helper or injects a candidate readiness failure.
// verify_web_local_engine_installer_ci.ps1 registers this program as the helper's
// "Debugger" on a disposable runner, so Windows starts
//   installer_helper_delay.exe <milliseconds> [fail-candidate-readiness] <original command line>
// instead of the helper. The normal path returns the original helper's exit code.
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

static class InstallerHelperDelay
{
    const int Failed = 97;
    const uint DebugOnlyThisProcess = 2;
    const string Nested = "LMO_INSTALLER_HELPER_DELAYED";

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct StartupInfo
    {
        public int Size;
        public string Reserved, Desktop, Title;
        public int X, Y, XSize, YSize, XChars, YChars, Fill, Flags;
        public short ShowWindow, ReservedBytes;
        public IntPtr ReservedData, Input, Output, Error;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct ProcessInfo
    {
        public IntPtr Process, Thread;
        public uint ProcessId, ThreadId;
    }

    [DllImport("kernel32.dll")]
    static extern IntPtr GetCommandLineW();
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool CreateProcessW(string application, StringBuilder command, IntPtr processSecurity,
        IntPtr threadSecurity, bool inherit, uint flags, IntPtr environment, string directory,
        ref StartupInfo startup, out ProcessInfo process);
    [DllImport("kernel32.dll")]
    static extern bool DebugSetProcessKillOnExit(bool kill);
    [DllImport("kernel32.dll")]
    static extern bool DebugActiveProcessStop(uint processId);
    [DllImport("kernel32.dll")]
    static extern bool TerminateProcess(IntPtr process, uint code);
    [DllImport("kernel32.dll")]
    static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32.dll")]
    static extern bool GetExitCodeProcess(IntPtr process, out uint code);

    // Remove one token and keep the remaining text, including its quotes, as is.
    static string TakeToken(ref string text)
    {
        text = text.TrimStart(' ', '\t');
        int end = text.StartsWith("\"") ? text.IndexOf('"', 1) + 1 : text.IndexOfAny(new[] { ' ', '\t' });
        if (end <= 0) end = text.Length;
        string token = text.Substring(0, end);
        text = text.Substring(end).TrimStart(' ', '\t');
        return token;
    }

    static bool IsCandidateReadinessCheck(string command)
    {
        string helperFolder = Path.GetDirectoryName(TakeToken(ref command).Trim('"'));
        if (TakeToken(ref command) != "--probe-running-engine" ||
            TakeToken(ref command) != "--wait-for-ready" ||
            TakeToken(ref command) != "--manifest") return false;

        // The candidate uses the manifest extracted beside the helper. The
        // rollback probe uses the restored installation's manifest instead.
        string manifestFolder = Path.GetDirectoryName(TakeToken(ref command).Trim('"'));
        return !string.IsNullOrEmpty(helperFolder) &&
            string.Equals(helperFolder, manifestFolder, StringComparison.OrdinalIgnoreCase);
    }

    static int Main()
    {
        string command = Marshal.PtrToStringUni(GetCommandLineW());
        TakeToken(ref command);
        int delay;
        if (!int.TryParse(TakeToken(ref command), out delay) || delay < 0 || command.Length == 0) return Failed;
        bool nested = Environment.GetEnvironmentVariable(Nested) != null;
        bool failReadiness = false;
        if (command.StartsWith("fail-candidate-readiness ", StringComparison.Ordinal))
        {
            TakeToken(ref command);
            failReadiness = !nested && IsCandidateReadinessCheck(command);
        }
        // A one-file helper starts itself again. Only its first start is slow.
        if (!nested) Thread.Sleep(delay);
        Environment.SetEnvironmentVariable(Nested, "1");
        Environment.SetEnvironmentVariable("_NO_DEBUG_HEAP", "1");

        // Windows ignores the "Debugger" value for a process created by a
        // debugger, so the original starts instead of this program again.
        var startup = new StartupInfo();
        startup.Size = Marshal.SizeOf(typeof(StartupInfo));
        ProcessInfo child;
        if (!CreateProcessW(null, new StringBuilder(command, 32768), IntPtr.Zero, IntPtr.Zero, false,
            DebugOnlyThisProcess, IntPtr.Zero, null, ref startup, out child)) return Failed;
        DebugSetProcessKillOnExit(false);
        if (!DebugActiveProcessStop(child.ProcessId))
        {
            TerminateProcess(child.Process, Failed);
            return Failed;
        }
        uint code;
        WaitForSingleObject(child.Process, 0xFFFFFFFF);
        if (!GetExitCodeProcess(child.Process, out code)) return Failed;
        // Let the real engine reach the point where it can accept a stop
        // request. An actual probe failure must not count as an injected one.
        if (failReadiness) return code == 0 ? 3 : Failed;
        return unchecked((int)code);
    }
}
