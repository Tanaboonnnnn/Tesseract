"""Pure receipt checks, not an installed-run substitute."""
import runpy, unittest
from pathlib import Path
g = runpy.run_path(str(Path(__file__).with_name('verify-stable-gate.py')))
check, locks = g['verify'], g['LOCKS']
sha = 'a' * 40
class StableGate(unittest.TestCase):
    def receipt(self, platform):
        old = next(p[3] for p in locks if p[0] == platform)
        return dict(platform=platform, to='1.0.1', commit=sha, oldSha256=old, oldBuild='1'*64,
                    newBuild='2'*64, sha256='3'*64, retainedWorkspace=True, retainedProfile=True,
                    installedNewModelPreview=True, installedStdioReopen=True,
                    mode='same-package apt upgrade no purge' if platform=='ubuntu' else 'binary-only uninstall then same-state install',
                    directOverwrite='refused exit 4', **{'from':'0.6.8-desktop-candidate.1'})
    def test_each_os(self):
        for p in ('windows', 'ubuntu'):
            j=self.receipt(p); check(j, p, j['oldSha256'], sha, j['sha256'])
    def test_no_skips_substitutions_or_partial_runs(self):
        for field,new in (('installedStdioReopen',False),('installedNewModelPreview',False),('retainedWorkspace',False),
                          ('oldBuild','2'*64),('commit','0'*40),('oldSha256','0'*64),('sha256','0'*64),
                          ('to','1.0.0'),('directOverwrite','allowed'),('mode','purged')):
            with self.subTest(field=field):
                j=self.receipt('windows'); old=j['oldSha256']; j[field]=new
                with self.assertRaises(AssertionError): check(j,'windows',old,sha,'3'*64)
    def test_missing_receipt_field(self):
        j=self.receipt('ubuntu');del j['installedStdioReopen']
        with self.assertRaises(KeyError): check(j,'ubuntu',j['oldSha256'],sha,j['sha256'])
if __name__=='__main__': unittest.main()
