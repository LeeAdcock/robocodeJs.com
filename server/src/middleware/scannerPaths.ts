import { NextFunction, Request, Response } from 'express';

import { isScannerPath } from '../util/scannerPaths';

// Answer scanner probes with a bare 404, whatever the method. Not given a LogEvent:
// probes are constant background, and the ordinary request log line covers them.
const scannerPaths = (req: Request, res: Response, next: NextFunction) => {
  if (!isScannerPath(req.path)) return next();
  res.status(404).type('txt').send('Not found');
};

export default scannerPaths;
