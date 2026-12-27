// Release check only: imitates a PC on which the installer helper starts slowly.
// verify_web_local_engine_installer_ci.ps1 registers this program as the helper's
// "Debugger" on a disposable runner, so Windows starts
//   installer_helper_delay.exe <milliseconds> <original command line>
// instead of the helper. It waits, runs the original and returns its exit code.
using System;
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

    static int Main()
    {
        string command = Marshal.PtrToStringUni(GetCommandLineW());
        TakeToken(ref command);
        int delay;
        if (!int.TryParse(TakeToken(ref command), out delay) || delay < 0 || command.Length == 0) return Failed;
        // A one-file helper starts itself again. Only its first start is slow.
        if (Environment.GetEnvironmentVariable(Nested) == null) Thread.Sleep(delay);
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
        return GetExitCodeProcess(child.Process, out code) ? unchecked((int)code) : Failed;
    }
}
