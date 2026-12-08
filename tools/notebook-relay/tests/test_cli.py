"""Integration tests use the same command and actual kernels that users run."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest

import nbformat as nb

from notebook_relay.report import render
from notebook_relay.store import Store, job_state

PROJECT = Path(__file__).resolve().parents[1]
KERNEL = "python3"


class Integration(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.workspace = Path(self.tmp.name)
        self.state = self.workspace / "state"
        # Real kernel uses only fixture inputs; no project/personal paths are read.
        self.env = os.environ.copy()
        src = PROJECT / "src"
        self.env["PYTHONPATH"] = os.pathsep.join(filter(None,(str(src),self.env.get("PYTHONPATH"))))
        self.env["IPYTHONDIR"] = str(self.workspace / "ipython")
        self.env["JUPYTER_CONFIG_DIR"] = str(self.workspace / "jupyter")
        self.env["JUPYTER_RUNTIME_DIR"] = str(self.workspace / "runtime")
        self.base = [sys.executable,"-m","notebook_relay","--state-dir",str(self.state)]
        self.jobs = []

    def tearDown(self):
        if self.jobs:
            # Release any gate even if an earlier assertion failed.
            (self.workspace / "release").touch()
            for job in self.jobs:
                self.command("wait",job,"--timeout","10")
        self.tmp.cleanup()

    def command(self,*args):
        return subprocess.run(self.base+list(map(str,args)), cwd=self.workspace, env=self.env,
                              capture_output=True, text=True, encoding="utf-8", timeout=30)

    def document(self,*cells):
        path = self.workspace/"story.ipynb"
        document=nb.v4.new_notebook(cells=[nb.v4.new_code_cell(code) if isinstance(code,str)
                                         else code for code in cells])
        nb.write(document,path)
        return path

    def submit(self,path,*args):
        r=self.command("submit",path,"--trust","--json",*args)
        self.assertEqual(r.returncode,0,r.stderr)
        job=json.loads(r.stdout)["id"]
        self.jobs.append(job)
        return job

    def get_events(self,job,*args):
        r=self.command("logs",job,"--json",*args)
        self.assertEqual(r.returncode,0,r.stderr)
        return [json.loads(e) for e in r.stdout.splitlines()]

    def test_detach_kill_observer_reconnect_and_restore_rich_outputs(self):
        # Hold the worker in the first cell until the job's first observer actually dies.
        # No timing-only assumption is used to determine when the cut occurred.
        path=self.document(
            "from pathlib import Path\nimport sys,time\nsecret=40\n"
            "print('first',flush=True)\n"
            "deadline=time.monotonic()+12\n"
            "while not Path('release').is_file():\n"
            "    if time.monotonic()>=deadline: raise RuntimeError('test gate timeout')\n"
            "    time.sleep(.08)\n"
            "print('second',flush=True)\nprint('stderr evidence',file=sys.stderr,flush=True)",
            "from IPython.display import display,Image,HTML\n"
            "display(Image(data=bytes.fromhex('89504e470d0a1a0a0000000d4948445200000001000000010804000000b51c0c020000000b4944415478da6364f80f00010501012718e3660000000049454e44ae426082')))\n"
            "display(HTML('<script>alert(1)</script>'))\nprint(secret+2,flush=True)",
        )
        original=path.read_bytes()
        job=self.submit(path)
        with (self.workspace/"observer.jsonl").open("wb") as observer_file:
            observer=subprocess.Popen(self.base+["logs",job,"--follow","--json"],env=self.env,
                                      cwd=self.workspace,stdout=observer_file,stderr=subprocess.DEVNULL)
            try:
                deadline=time.monotonic()+12
                while time.monotonic()<deadline:
                    lines=(self.workspace/"observer.jsonl").read_text().splitlines()
                    first=next((json.loads(l) for l in lines if "first" in l),None)
                    if first:
                        break
                    time.sleep(.10)
                else:
                    self.fail("observer never saw the first line")
                self.assertEqual(first["kind"],"stream")
                self.assertIsNone(observer.poll())
                observed_status=self.command("status",job,"--json")
                self.assertEqual(json.loads(observed_status.stdout)["state"],"running")
            finally:
                observer.kill()
                observer.wait(timeout=5)
        (self.workspace/"release").touch()
        wait=self.command("wait",job,"--timeout","15","--json")
        self.assertEqual(wait.returncode,0,wait.stdout+wait.stderr)
        result=json.loads(wait.stdout)
        self.assertEqual((result["state"],result["done"],result["total"]),("succeeded",2,2))
        later=self.get_events(job,"--after",first["sequence"])
        self.assertTrue(all(e["sequence"]>first["sequence"] for e in later))
        output="".join(e["payload"]["text"] for e in later if e["kind"]=="stream")
        self.assertIn("second",output)
        self.assertIn("42",output)
        self.assertIn("stderr evidence",output)
        self.assertNotIn("first",output)

        out=self.workspace/"output.ipynb"
        html=self.workspace/"output.html"
        journal=self.workspace/"output.jsonl"
        for fmt,target in (("notebook",out),("html",html),("jsonl",journal)):
            self.assertEqual(self.command("export",job,"--format",fmt,"--output",target).returncode,0)
        result_nb=nb.read(out,as_version=4)
        self.assertIn("image/png",result_nb.cells[1].outputs[0].data)
        self.assertEqual(hashlib.sha256(out.read_bytes()).hexdigest(),result["output_sha256"])
        self.assertEqual(json.loads(journal.read_text().splitlines()[-1])["kind"],"succeeded")
        contents=html.read_text()
        self.assertIn('data:image/png;base64,',contents)
        self.assertIn('Not rendered: text/html',contents)
        self.assertNotIn('<script>alert(1)</script>',contents)
        self.assertEqual(path.read_bytes(),original)
        self.assertEqual(self.command("export",job,"--output",out).returncode,2)
        self.assertEqual(self.command("export",job,"--format","jsonl","--output",journal).returncode,2)

    def test_cancel_is_durable_and_stops_before_the_next_cell(self):
        path=self.document(
            "from pathlib import Path\nimport time\nprint('started',flush=True)\n"
            "deadline=time.monotonic()+12\n"
            "while not Path('release').is_file():\n"
            "    if time.monotonic()>=deadline: raise RuntimeError('gate timeout')\n"
            "    time.sleep(.08)\nprint('finishes first',flush=True)",
            "from pathlib import Path\nPath('must-not-run').touch()",
        )
        job=self.submit(path)
        deadline=time.monotonic()+10
        while time.monotonic()<deadline:
            if any(e["payload"].get("text")=="started\n" for e in self.get_events(job)):
                break
            time.sleep(.1)
        else:
            self.fail("first cell never started")
        self.assertEqual(self.command("cancel",job).returncode,0)
        self.assertIn("already requested", self.command("cancel",job).stdout)
        (self.workspace/"release").touch()
        result=self.command("wait",job,"--timeout","12","--json")
        self.assertEqual(result.returncode,4,result.stdout+result.stderr)
        self.assertEqual(json.loads(result.stdout)["done"],1)
        self.assertFalse((self.workspace/"must-not-run").exists())
        out=self.workspace/"cancelled.ipynb"
        self.assertEqual(self.command("export",job,"--output",out,"--partial").returncode,0)
        self.assertEqual(nb.read(out,as_version=4).cells[0].outputs[-1].text,"finishes first\n")

    def test_cell_failure_checkpoint_and_legacy_outputs_removed(self):
        old=nb.v4.new_code_cell("print('fresh')",execution_count=90,
                               outputs=[nb.v4.new_output("stream",name="stdout",text="stale")])
        source=self.document(old,"raise RuntimeError('deliberate failure')","print('never executed')")
        job=self.submit(source)
        failed=self.command("wait",job,"--timeout","15","--json")
        self.assertEqual(failed.returncode,1,failed.stdout+failed.stderr)
        self.assertEqual(json.loads(failed.stdout)["done"],1)
        self.assertEqual(self.command("export",job,"--output",self.workspace/"bad.ipynb").returncode,2)
        out=self.workspace/"partial.ipynb"
        self.assertEqual(self.command("export",job,"--output",out,"--partial").returncode,0)
        saved=nb.read(out,as_version=4)
        self.assertEqual(saved.cells[0].outputs[0].text,"fresh\n")
        self.assertEqual(saved.cells[1].outputs[0].output_type,"error")
        self.assertEqual(saved.cells[2].outputs,[])
        self.assertEqual([e["kind"] for e in self.get_events(job)][-1],"failed")

    def test_cell_timeout_is_terminal(self):
        job=self.submit(self.document("import time\ntime.sleep(12)"),"--cell-timeout","1")
        r=self.command("wait",job,"--timeout","18","--json")
        self.assertEqual(r.returncode,1,r.stdout+r.stderr)
        self.assertIn("time limit",json.loads(r.stdout)["error"])

    def test_wait_timeout_and_rejected_trust_gate(self):
        path=self.document("from pathlib import Path\nimport time\ntime.sleep(3)\nPath('written').write_text('ok')")
        self.assertEqual(self.command("submit",path).returncode,2)
        self.assertFalse((self.workspace/"written").exists())
        job=self.submit(path)
        self.assertEqual(self.command("wait",job,"--timeout","1").returncode,124)
        self.assertEqual(self.command("wait",job,"--timeout","12").returncode,0)
        self.assertEqual((self.workspace/"written").read_text(),"ok")

    def test_no_runnable_cells_and_invalid_id(self):
        skipped=nb.v4.new_code_cell("raise AssertionError", metadata={"tags":["skip-execution"]})
        self.assertEqual(self.command("submit",self.document(skipped),"--trust").returncode,2)
        r=self.command("status","../escapes")
        self.assertEqual(r.returncode,2)
        self.assertIn("Invalid job ID",r.stderr)

    def test_native_skip_and_worker_does_not_accept_second_claim(self):
        skip=nb.v4.new_code_cell("raise AssertionError",metadata={"tags":["skip-execution"]})
        job=self.submit(self.document(skip,"print('only code cell to run')"))
        r=self.command("wait",job,"--timeout","15","--json")
        self.assertEqual(r.returncode,0,r.stdout+r.stderr)
        self.assertEqual(json.loads(r.stdout)["total"],1)
        self.assertEqual(self.command("_worker",job).returncode,2)
        self.assertEqual(len([x for x in self.get_events(job) if x["kind"]=="worker_started"]),1)

    def test_checksum_prevents_reexport_after_tampering(self):
        job=self.submit(self.document("print('valid')"))
        self.assertEqual(self.command("wait",job,"--timeout","15").returncode,0)
        (self.state/"jobs"/job/"result.ipynb").write_text("tampered")
        r=self.command("export",job,"--output",self.workspace/"export.ipynb")
        self.assertEqual(r.returncode,2)
        self.assertIn("checksum",r.stderr)


class StoreTests(unittest.TestCase):
    def test_stale_distinct_from_failure(self):
        state={"status":"running","updated":100}
        self.assertEqual(job_state(state,now=121),"stale")
        self.assertEqual(job_state(state,now=110),"running")
        self.assertEqual(job_state({"status":"failed","updated":100},now=200),"failed")

    def test_transition_and_cursor_no_duplicate(self):
        with tempfile.TemporaryDirectory() as p:
            store=Store(Path(p))
            job=store.create("input",b"a","/","python3",100,1)
            self.assertTrue(store.claim(job))
            self.assertFalse(store.claim(job))
            for _ in range(258):
                store.emit(job,"custom")
            first=store.events(job,0)
            rest=store.events(job,first[-1]["sequence"])
            self.assertEqual((len(first),len(rest)),(256,4))
            self.assertEqual(first[-1]["sequence"]+1,rest[0]["sequence"])
            store.finish(job,"succeeded",output="abc")
            store.finish(job,"failed",error="later overwrite")
            self.assertEqual(store.get(job)["status"],"succeeded")

    def test_report_escapes_sensitive_mime_and_metadata(self):
        record=dict(name="<script>evil()",status="failed",error="<b>opaque</b>",done=0,total=0,
                    id="a"*32,input_sha256="b"*64)
        content=nb.v4.new_notebook(cells=[nb.v4.new_code_cell("'<img>'",outputs=[
            nb.v4.new_output("display_data",data={"text/html":"<iframe src=bad>","image/svg+xml":"<svg/>",
                "text/plain":"<iframe>","image/png":"not-a-real-png"}
            )])])
        html=render(record,nb.writes(content).encode()).decode()
        self.assertNotIn("<script>evil()",html)
        self.assertNotIn("<iframe",html)
        self.assertNotIn("<svg",html)
        self.assertNotIn("data:image/png",html)
        self.assertIn("default-src 'none'",html)
        self.assertIn("&lt;iframe&gt;",html)


if __name__=="__main__":
    unittest.main()
